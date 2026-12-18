#!/usr/bin/env node
/**
 * The engine's MCP tools over stdio, for hosts that start MCP servers as
 * commands: every JSON-RPC line on stdin is POSTed to `<url>/mcp` with the key,
 * and the answer goes back as one line on stdout. The engine speaks plain JSON
 * and keeps no MCP session, so this is a pipe, with one exception: the tools
 * that write a conversation (`session_open`, `session_append`, for hosts with no
 * hooks) are left out of `tools/list` and a call of either is refused here,
 * saying why. The plugin's hooks already save every turn; an agent writing the
 * conversation too saves it twice, under its own made-up timeline.
 *
 * The address and key are read from the client configuration (or EVEROS_URL /
 * EVEROS_KEY) for every message, the way the hooks read them: the key is never
 * written into the host's own config, and connecting takes effect without a
 * restart. What goes wrong on the way is the answer to that request, as a
 * JSON-RPC error the host shows; a notification just gets nothing back.
 *
 * Each request also names the project directory it was started for, as the
 * anchors a session from there carries (`X-EverOS-Anchors`: the normalised
 * origin remote and the checkout's top level, each percent-encoded,
 * comma-separated): a collab tool called without a project takes that
 * directory's project. The directory is CLAUDE_PROJECT_DIR, else the working
 * directory; one inside this plugin (Codex starts the server here) names none.
 *
 * stdout carries answers only; diagnostics go to stderr.
 */
import { PERSONAL_SEARCH_GUIDANCE, SEARCH_SCHEMA, searchInput } from "./hooks/scripts/lib/search.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { resolveAnchors } from "./hooks/scripts/lib/anchors.js";
import { loadConfig } from "./hooks/scripts/lib/config.js";
import { AGENT_NAME } from "./hooks/scripts/lib/constants.js";
import { switchPrompts } from "./hooks/scripts/lib/switch-prompt.js";
import { resumePairing } from "./hooks/scripts/lib/pairing.js";
import { onboarding, joinInstructions } from "./hooks/scripts/lib/connection.js";
import { isWorkspaceTool, PROJECT_TOOLS, runWorkspaceTool, STATUS_TOOL } from "./hooks/scripts/lib/workspace.js";
import { includesCredential } from "./hooks/scripts/lib/credentials.js";
import { toolRefreshFile } from "./hooks/scripts/lib/state.js";
import { existingAbsDir, isInsideDir, redeemInvite } from "./hooks/scripts/lib/join.js";

const CALL_TIMEOUT_MS = 300_000;
const HANDSHAKE_TIMEOUT_MS = 3_000;
const HANDSHAKE_METHODS = new Set(["initialize", "ping", "tools/list"]);
const WATCH_INTERVAL_MS = 500;
const RECOVERY_INITIAL_MS = 2_000;
const RECOVERY_MAX_MS = 30_000;
const RECOVERY_PROBE_BODY = JSON.stringify({ jsonrpc: "2.0", id: "__everos_probe", method: "tools/list" });
const HIDDEN_TOOLS = new Set(["session_open", "session_append"]);
const HIDDEN_WHY =
  "Not offered by the EverOS plugin: it already saves this conversation, every finished turn, " +
  "through its hooks. session_open and session_append are for hosts without those hooks; " +
  "here they would save it a second time. Nothing was saved.";
resumePairing();
const JOIN_TOOL = {
  name: "everos_join",
  description:
    "To connect to EverOS, first check everos_status. Use the original invitation or personal connection code, or use connect when sign-in is offered. For a project invitation with an existing verified account, wait for the person to decide inside the assistant. Never answer for them or open a page for this choice. For browser requests, open the private review page once in the user's local browser unless already open. In Codex use its built-in browser. Show matching characters privately. If navigation is unavailable, let the user click the private link. Never put a pairing link into a command. Never select personal memory or submit on their behalf. To change, remove or review saved connections, use code connections. The person chooses privately. " +
    "The plugin saves credentials locally after verification. The secret key is never returned. Reply briefly in the user's language. Include any required setup step first. If the result offers a history preview, relay the offer once including what the assistant model would see. Wait for consent before following the import-history skill for agent-preview. Never start an import on join.",
  inputSchema: {
    type: "object",
    properties: {
      code: { type: "string", description: "Original invitation link, message, 26-character code, evr-inv-…, connect to sign in or connections to review saved choices." },
      name: { type: "string", description: "Optional display name (defaults to git config user.name in cwd or global git config)." },
      email: { type: "string", description: "Optional email address (defaults to git config user.email in cwd or global git config)." },
      cwd: {
        type: "string",
        description:
          "Optional absolute path of the current workspace/repository directory (used locally to read repo-local git user.name and user.email when the MCP server runs outside the repo).",
      },
    },
    required: ["code"],
  },
};

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));

function usableWorkspaceDir(candidate) {
  const valid = existingAbsDir(candidate);
  if (!valid) return null;
  return isInsideDir(PLUGIN_ROOT, valid) ? null : valid;
}

function codexMetaWorkspace(meta) {
  const ws = meta?.["x-codex-turn-metadata"]?.workspaces;
  if (!ws || typeof ws !== "object" || Array.isArray(ws)) return null;
  const dirs = Object.keys(ws).map(usableWorkspaceDir).filter(Boolean);
  return dirs.length === 1 ? dirs[0] : null;
}

function resolveJoinCwd(args, meta) {
  return (
    usableWorkspaceDir(args?.cwd) ??
    codexMetaWorkspace(meta) ??
    usableWorkspaceDir(process.env.CLAUDE_PROJECT_DIR) ??
    usableWorkspaceDir(process.cwd()) ??
    null
  );
}

function projectAnchors() {
  const dir = path.resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const inside = path.relative(PLUGIN_ROOT, dir);
  if (inside === "" || (!inside.startsWith("..") && !path.isAbsolute(inside))) return "";
  return resolveAnchors(dir).map(encodeURIComponent).join(",");
}

const ANCHORS = projectAnchors();

/** The one message on the line; null for a batch or what is not JSON. */
function messageOf(line) {
  try {
    const message = JSON.parse(line);
    return message && typeof message === "object" && !Array.isArray(message) ? message : null;
  } catch {
    return null;
  }
}

function idOf(line) {
  try {
    const message = JSON.parse(line);
    return message && typeof message === "object" && !Array.isArray(message) && "id" in message ? message.id : undefined;
  } catch {
    return null; // not JSON: the engine would say -32700 with a null id
  }
}

function configSignature(cfg = loadConfig()) {
  return `${cfg.url ?? ""}\0${cfg.key ?? ""}`;
}

let stdinClosed = false;
let initialized = false;
let degradedByFailure = false;
let connectWatcher = null;
let watchBaseline = null;
let recoveryTimer = null;
let recoveryAbort = null;
let recoveryBaseline = null;
let refreshFile = null;

// Approval can add board access without changing the key. Watch only the
// local hook signal and let the normal, authenticated tools/list provide it.
function watchForProject(file) {
  if (refreshFile === file) return;
  if (refreshFile) fs.unwatchFile(refreshFile);
  refreshFile = file;
  if (file) fs.watchFile(file, { persistent: false, interval: WATCH_INTERVAL_MS }, (now, before) => {
    if (stdinClosed || !now.nlink || now.mtimeMs === before.mtimeMs) return;
    watchForProject(null);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n");
  });
}

function stopRecoveryProbe() {
  if (recoveryTimer !== null) {
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }
  if (recoveryAbort !== null) {
    recoveryAbort.abort();
    recoveryAbort = null;
  }
  recoveryBaseline = null;
}

function stopWatchingConnect() {
  if (connectWatcher !== null) {
    clearInterval(connectWatcher);
    connectWatcher = null;
    watchBaseline = null;
  }
  stopRecoveryProbe();
}

function isRecoverableError(reason) {
  if (!reason) return false;
  if (/pending_approval|waiting for an admin to approve/i.test(reason)) return true;
  if (/\bHTTP (?:401|403)\b/i.test(reason)) return false;
  return true;
}

/**
 * When degraded by a recoverable engine failure (pending approval on an older
 * engine, engine temporarily down, or 5xx), probe tools/list with bounded
 * backoff so hosts with list_changed support refresh automatically once ready.
 */
function scheduleRecoveryProbe(baseline, delayMs = RECOVERY_INITIAL_MS) {
  if (stdinClosed || !degradedByFailure) return;
  if (recoveryBaseline === baseline && (recoveryTimer !== null || recoveryAbort !== null)) return;
  stopRecoveryProbe();
  recoveryBaseline = baseline;
  recoveryTimer = setTimeout(() => {
    recoveryTimer = null;
    if (stdinClosed || !degradedByFailure) {
      stopRecoveryProbe();
      return;
    }
    const cfg = loadConfig();
    if (!cfg.url || !cfg.key || configSignature(cfg) !== baseline) {
      stopRecoveryProbe();
      return;
    }
    const abort = new AbortController();
    recoveryAbort = abort;
    forward(RECOVERY_PROBE_BODY, HANDSHAKE_TIMEOUT_MS, abort.signal)
      .then((answer) => {
        if (recoveryAbort === abort) recoveryAbort = null;
        if (stdinClosed || !degradedByFailure || configSignature(loadConfig()) !== baseline) return;
        if (Array.isArray(answer?.result?.tools)) {
          degradedByFailure = false;
          stopWatchingConnect();
          process.stderr.write("[everos mcp] engine recovered; refreshing tool list\n");
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
          return;
        }
        recoveryBaseline = null;
        scheduleRecoveryProbe(baseline, Math.min(delayMs * 2, RECOVERY_MAX_MS));
      })
      .catch((error) => {
        if (recoveryAbort === abort) recoveryAbort = null;
        if (stdinClosed || !degradedByFailure || configSignature(loadConfig()) !== baseline) return;
        if (!isRecoverableError(error?.message)) {
          stopRecoveryProbe();
          process.stderr.write(`[everos mcp] stopped recovery probe: ${error?.message ?? error}\n`);
          return;
        }
        recoveryBaseline = null;
        scheduleRecoveryProbe(baseline, Math.min(delayMs * 2, RECOVERY_MAX_MS));
      });
  }, delayMs);
  recoveryTimer.unref();
}

/**
 * When started before joining (or when the saved engine is unreachable/rejected),
 * watch for credentials written externally (e.g. by the desktop app or another
 * session) and, for recoverable engine failures, probe until tools/list succeeds,
 * then notify the host to refresh tools/list.
 */
function watchForConnect(baseline = configSignature(), reason = null) {
  if (stdinClosed) return;
  const sameBaseline = connectWatcher !== null && watchBaseline === baseline;
  if (!sameBaseline) {
    stopWatchingConnect();
    watchBaseline = baseline;
    connectWatcher = setInterval(() => {
      const cfg = loadConfig();
      if (cfg.url && cfg.key && configSignature(cfg) !== watchBaseline) {
        degradedByFailure = false;
        stopWatchingConnect();
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
      }
    }, WATCH_INTERVAL_MS);
    connectWatcher.unref();
  }
  if (degradedByFailure && isRecoverableError(reason)) {
    scheduleRecoveryProbe(baseline);
  }
}

function joinToolFor(reason = null) {
  if (!reason) return { ...JOIN_TOOL, description: `${JOIN_TOOL.description} ${joinInstructions(loadConfig())}` };
  const pendingApproval = /pending_approval|waiting for an admin to approve/i.test(reason);
  const authRejected = /\bHTTP 401\b/i.test(reason);
  const hint = pendingApproval
    ? "Your request is waiting for administrator approval. Continue here after approval without resubmitting the invitation."
    : authRejected
      ? "The saved key was rejected. Ask for a fresh personal connection code from Agent tools for the same identity, or sign in again. Keep invitations for after recovery."
      : /\bHTTP 403\b/i.test(reason)
        ? "Access is restricted. Check the current identity and permission. Keep the saved connection."
        : "Check the service address and network. Keep the saved connection. Retry after the service is available.";
  return {
    ...JOIN_TOOL,
    description: `${JOIN_TOOL.description} (Saved connection unavailable: ${reason}. ${hint})`,
  };
}

function answerLocally(message, reason = null, baseline = configSignature()) {
  if (message?.method === "initialize" && "id" in message) {
    initialized = true;
    watchForConnect(baseline, reason);
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "everos", version: "2.0.0" },
      },
    };
  }
  if (message?.method === "ping" && "id" in message) {
    return { jsonrpc: "2.0", id: message.id, result: {} };
  }
  if (message?.method === "tools/list" && "id" in message) {
    watchForConnect(baseline, reason);
    return { jsonrpc: "2.0", id: message.id, result: { tools: [joinToolFor(reason), STATUS_TOOL] } };
  }
  return null;
}

function codexHooksStatus() {
  if (AGENT_NAME !== "codex") return "ok";
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  let text;
  try {
    text = fs.readFileSync(path.join(home, "config.toml"), "utf8");
  } catch {
    return "untrusted";
  }
  let section = "";
  let inEverosState = false;
  let hooksDisabled = false;
  const trustedSections = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      const m = /^\[+([^\]]+)\]+/.exec(line);
      section = m ? m[1].trim() : "";
      inEverosState = /^hooks\.state\..*everos/i.test(section);
      continue;
    }
    if (/^features$/i.test(section) && /^(?:hooks|codex_hooks)\s*=\s*false\b/i.test(line)) {
      hooksDisabled = true;
    }
    if (inEverosState && /^trusted_hash\s*=\s*(?:"[^"]+"|'[^']+')/.test(line)) {
      trustedSections.add(section);
      continue;
    }
    if (
      /^hooks\.state$/i.test(section) &&
      /everos/i.test(line) &&
      /trusted_hash\s*=\s*(?:"[^"]+"|'[^']+')/.test(line)
    ) {
      trustedSections.add(line.split("=", 1)[0].trim());
    }
  }
  if (hooksDisabled) return "disabled";
  return trustedSections.size >= 6 ? "maybe_trusted" : "untrusted";
}

function codexActivation() {
  switch (codexHooksStatus()) {
    case "disabled":
      return "Codex hooks are disabled. Enable hooks in Codex to use automatic memory where your settings allow it.";
    case "untrusted":
      return "To let Codex recall and save your work, run /hooks, trust EverOS, then start a new conversation.";
    default:
      return "Start a new Codex session to use EverOS where your memory settings allow it.";
  }
}

const prompts = switchPrompts(request => process.stdout.write(JSON.stringify(request) + "\n"));

async function handleJoinTool(args, meta, id) {
  const config = loadConfig();
  // The model has no choice or force argument. Only the host can approve.
  const result = await redeemInvite({
    switchPrompt: prompt => prompts.ask(id, prompt),
    activation: AGENT_NAME === "codex" ? codexActivation() : undefined,
    rawCode: args?.code ?? "",
    review: true,
    name: args?.name ?? null,
    email: args?.email ?? null,
    force: false,
    config,
    cwd: resolveJoinCwd(args, meta),
  });
  if (AGENT_NAME === "codex" && result.reviewUrl) {
    result.message += "\n" + codexActivation();
  }
  if (AGENT_NAME === "claude-code" && result.reviewUrl) {
    const { openReview } = await import("./hooks/scripts/lib/web-login.js");
    if (await openReview(result)) {
      result.message = "Browser open requested. Do not open another tab. " + result.message;
    }
  }
  return result;
}

async function forward(line, timeoutMs = CALL_TIMEOUT_MS, externalSignal = null, config = loadConfig()) {
  const { url, key, clientConfig } = config;
  if (!url || !key) {
    throw new Error(onboarding(config));
  }
  let controller = null;
  let timer = null;
  let onExternalAbort = null;
  let signal;
  if (externalSignal) {
    controller = new AbortController();
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    signal = controller.signal;
  } else {
    signal = AbortSignal.timeout(timeoutMs);
  }
  let res;
  let text;
  try {
    res = await fetch(`${url}/mcp`, {
      redirect: "error",
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(ANCHORS ? { "x-everos-anchors": ANCHORS } : {}),
      },
      body: line,
      signal,
    });
    text = await res.text();
  } catch (error) {
    throw new Error(`cannot reach ${url}: ${error?.cause?.code ?? error?.cause?.message ?? error?.message ?? error}`);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (onExternalAbort) externalSignal.removeEventListener("abort", onExternalAbort);
  }
  if (!config.isCurrent()) throw new Error("EverOS connection changed. Discarding the previous response.");
  if (res.status === 202) return null;
  if (text.trim() === "") {
    if (res.ok) return null;
    throw new Error(`HTTP ${res.status}: empty response`);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: not JSON`);
  }
  // A JSON-RPC answer on 2xx/400 (the engine answers a malformed message with
  // 400 and a JSON-RPC error); auth/server failures (401, 403, 5xx) or non-RPC
  // bodies are surfaced as transport/auth errors so handshake fallback triggers.
  if (
    res.status !== 401 &&
    res.status !== 403 &&
    res.status < 500 &&
    (body?.jsonrpc || Array.isArray(body))
  ) {
    return body;
  }
  const said = body?.error?.code === "pending_approval" ? "pending_approval" : body?.error?.message ?? body?.error;
  const safe = typeof said === "string" && !includesCredential(said) && !said.includes(key);
  throw new Error(`HTTP ${res.status}: ${safe ? said.slice(0, 200) : "service request failed"}`);
}

// Each line is forwarded as it arrives; answers may come back out of order,
// which JSON-RPC allows (they carry their request's id). A batch (an array,
// dropped from MCP in 2025-06-18; neither host sends one) goes through as it
// is, the hidden tools included.
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("close", () => {
  stdinClosed = true;
  watchForProject(null);
  prompts.close();
  stopWatchingConnect();
});
input.on("line", async (line) => {
  if (!line.trim()) return;
  const message = messageOf(line);
  if (prompts.receive(message)) return;
  if (message?.method === "notifications/initialized") {
    initialized = true;
  }
  if (message?.method === "server/discover" && "id" in message) {
    // EverOS answers the MCP 2026-07-28 server/discover probe with -32601; handle
    // locally so pre-initialize probes never stall on a dead engine or emit
    // notifications before initialize completes.
    const answer = { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } };
    process.stdout.write(`${JSON.stringify(answer)}\n`);
    return;
  }
  if (message?.method === "tools/call" && HIDDEN_TOOLS.has(message.params?.name)) {
    if (!("id" in message)) return; // drop notification calls to hidden tools too
    // a failed tool result, as the engine answers a failed op, so the model reads why
    const answer = { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: HIDDEN_WHY }], isError: true } };
    process.stdout.write(`${JSON.stringify(answer)}\n`);
    return;
  }
  if (message?.method === "tools/call" && message.params?.name === JOIN_TOOL.name && "id" in message) {
    handleJoinTool(message.params?.arguments ?? {}, message.params?._meta ?? null, message.id)
      .then((result) => {
        const answer = {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: result.message }], isError: !result.ok },
        };
        process.stdout.write(`${JSON.stringify(answer)}\n`);
        if (result.pending) {
          watchForConnect();
        } else if (result.ok) {
          degradedByFailure = false;
          stopWatchingConnect();
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
        }
      })
      .catch((error) => {
        const answer = {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: `EverOS: ${error.message}` }], isError: true },
        };
        process.stdout.write(`${JSON.stringify(answer)}\n`);
      });
    return;
  }
  if (includesCredential(message ?? line)) {
    if (message && "id" in message) {
      const error = { code: -32602, message: "EverOS: remove credentials from the tool input." };
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error })}\n`);
    }
    return;
  }
  const cfg = loadConfig();
  if (message?.method === "tools/call" && isWorkspaceTool(message.params?.name)) {
    if (!("id" in message)) return;
    const args = message.params.arguments ?? {};
    const result = await runWorkspaceTool(message.params.name, args, {
      config: cfg, cwd: resolveJoinCwd(args, message.params._meta),
      hooks: AGENT_NAME === "codex" ? codexHooksStatus() : undefined,
    });
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id,
      result: { content: [{ type: "text", text: result.text }], isError: !result.ok } }) + "\n");
    return;
  }
  const baseline = configSignature(cfg);
  if (!cfg.url || !cfg.key) {
    // Keep the MCP server alive before the user has joined, exposing local connection tools.
    if (message?.method === "notifications/initialized" || (message && !("id" in message))) return;
    const local = answerLocally(message, null, baseline);
    if (local) {
      process.stdout.write(`${JSON.stringify(local)}\n`);
      return;
    }
  }
  if (message?.method === "tools/call" && message.params?.name === "memory_search") {
    const { input, error } = searchInput(message.params.arguments, cfg);
    if (error) {
      if ("id" in message) console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: error } }));
      return;
    }
    message.params.arguments = input;
    line = JSON.stringify(message);
  }
  const timeoutMs = HANDSHAKE_METHODS.has(message?.method) ? HANDSHAKE_TIMEOUT_MS : CALL_TIMEOUT_MS;
  forward(line, timeoutMs, null, cfg)
    .then((answer) => {
      if (degradedByFailure) {
        degradedByFailure = false;
        stopWatchingConnect();
        if (initialized && message?.method !== "tools/list" && !stdinClosed) {
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
        }
      }
      if (answer === null) return;
      if (message?.method === "initialize" && answer?.result && typeof answer.result === "object") {
        initialized = true;
        // The bridge emits notifications/tools/list_changed on join or outage recovery
        // even when the upstream engine does not advertise listChanged itself.
        answer.result.capabilities = {
          ...(answer.result.capabilities ?? {}),
          tools: { ...(answer.result.capabilities?.tools ?? {}), listChanged: true },
        };
      }
      if (message?.method === "tools/list" && Array.isArray(answer.result?.tools)) {
        const filtered = answer.result.tools.filter((tool) => !HIDDEN_TOOLS.has(tool.name) && tool.name !== JOIN_TOOL.name && !isWorkspaceTool(tool.name));
        if (!stdinClosed) watchForProject(filtered.some(tool => tool.name === "board") ? null : toolRefreshFile(cfg.dataDir));
        const search = filtered.find((tool) => tool.name === "memory_search");
        if (search) {
          search.inputSchema = SEARCH_SCHEMA;
          search.description = [PERSONAL_SEARCH_GUIDANCE, search.description].filter(Boolean).join(" ");
        }
        answer.result.tools = [...filtered, JOIN_TOOL, STATUS_TOOL, ...PROJECT_TOOLS];
      }
      process.stdout.write(`${JSON.stringify(answer)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`[everos mcp] ${error.message}\n`);
      // Keep handshake/list alive if the saved engine is stopped, unreachable, or
      // refuses the saved key, so the host still loads everos_join to reconnect.
      if (cfg.url && cfg.key && message && "id" in message && HANDSHAKE_METHODS.has(message.method)) {
        degradedByFailure = true;
      }
      const fallback = answerLocally(message, error.message, baseline);
      if (fallback) {
        process.stdout.write(`${JSON.stringify(fallback)}\n`);
        return;
      }
      const id = idOf(line);
      if (id !== undefined) {
        const answer = { jsonrpc: "2.0", id, error: { code: -32000, message: `everos: ${error.message}` } };
        process.stdout.write(`${JSON.stringify(answer)}\n`);
      }
      // Mid-session engine outage or 401 on a configured server: start watching
      // for credential updates and ask the host to refresh tools/list once.
      if (cfg.url && cfg.key && id !== undefined) {
        degradedByFailure = true;
        const wasWatching = connectWatcher !== null && watchBaseline === baseline;
        watchForConnect(baseline, error.message);
        if (initialized && !wasWatching && !stdinClosed) {
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
        }
      }
    });
});
// Node exits on its own once stdin has closed and every answer is written.
