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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { resolveAnchors } from "./hooks/scripts/lib/anchors.js";
import { loadConfig } from "./hooks/scripts/lib/config.js";
import { AGENT_NAME } from "./hooks/scripts/lib/constants.js";
import { redeemInvite } from "./hooks/scripts/lib/join.js";

const CALL_TIMEOUT_MS = 300_000;
const HANDSHAKE_TIMEOUT_MS = 3_000;
const HANDSHAKE_METHODS = new Set(["initialize", "ping", "tools/list"]);
const WATCH_INTERVAL_MS = 500;
const HIDDEN_TOOLS = new Set(["session_open", "session_append"]);
const HIDDEN_WHY =
  "Not offered by the EverOS plugin: it already saves this conversation, every finished turn, " +
  "through its hooks. session_open and session_append are for hosts without those hooks; " +
  "here they would save it a second time. Nothing was saved.";
const JOIN_TOOL = {
  name: "everos_join",
  description:
    "Join an EverOS team engine or add another project with an invite code (evr-inv-...) or pasted invitation message, " +
    "saving credentials locally so EverOS memory activates immediately. The secret key is never returned.",
  inputSchema: {
    type: "object",
    properties: {
      code: { type: "string", description: "Invite code (evr-inv-...) or full invitation message containing it." },
      name: { type: "string", description: "Optional display name (defaults to git config user.name)." },
      email: { type: "string", description: "Optional email address (defaults to git config user.email)." },
    },
    required: ["code"],
  },
};

function projectAnchors() {
  const dir = path.resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const inside = path.relative(path.dirname(fileURLToPath(import.meta.url)), dir);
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
function stopWatchingConnect() {
  if (connectWatcher !== null) {
    clearInterval(connectWatcher);
    connectWatcher = null;
    watchBaseline = null;
  }
}
/**
 * When started before joining (or when the saved engine is unreachable/rejected),
 * watch for credentials written externally (e.g. by the desktop app or another
 * session) and notify the host to refresh tools/list.
 */
function watchForConnect(baseline = configSignature()) {
  if (stdinClosed) return;
  if (connectWatcher !== null && watchBaseline === baseline) return;
  stopWatchingConnect();
  watchBaseline = baseline;
  connectWatcher = setInterval(() => {
    const cfg = loadConfig();
    if (cfg.url && cfg.key && configSignature(cfg) !== watchBaseline) {
      stopWatchingConnect();
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
    }
  }, WATCH_INTERVAL_MS);
  connectWatcher.unref();
}

function joinToolFor(reason = null) {
  if (!reason) return JOIN_TOOL;
  const pendingApproval = /pending_approval|waiting for an admin to approve/i.test(reason);
  const authRejected = !pendingApproval && /\bHTTP (?:401|403)\b/i.test(reason);
  const hint = pendingApproval
    ? "Your join request is still waiting for a team admin to approve it; start a new agent session (or reload MCP tools) once approved."
    : authRejected
      ? "The saved key was rejected — call everos_join with a fresh invite code (evr-inv-...) from an admin on the same engine, or switch engines via the EverOS desktop app."
      : "Start the engine, or switch engines via the EverOS desktop app / local client.json.";
  return {
    ...JOIN_TOOL,
    description: `${JOIN_TOOL.description} (Saved engine unavailable: ${reason}. ${hint})`,
  };
}

function answerLocally(message, reason = null, baseline = configSignature()) {
  if (message?.method === "initialize" && "id" in message) {
    initialized = true;
    watchForConnect(baseline);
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
    watchForConnect(baseline);
    return { jsonrpc: "2.0", id: message.id, result: { tools: [joinToolFor(reason)] } };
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

async function handleJoinTool(args) {
  const config = loadConfig();
  // Never let a model-supplied tool argument overwrite a different saved engine URL;
  // switching engines requires out-of-band user action (desktop app or removing client.json).
  const result = await redeemInvite({
    rawCode: args?.code ?? "",
    name: args?.name ?? null,
    email: args?.email ?? null,
    force: false,
    config,
    cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
  });
  if (result.ok && AGENT_NAME === "codex") {
    const status = codexHooksStatus();
    const cleaned = result.message.replace(
      "; memory is active from your next message.",
      ".",
    );
    if (status === "disabled") {
      return {
        ...result,
        message:
          `${cleaned} WARNING: Codex hooks are disabled in config.toml ([features] hooks = false), so automatic recall and turn capture will not run (only manual MCP tools will work).`,
      };
    }
    if (status === "untrusted") {
      return {
        ...result,
        message:
          `${cleaned} WARNING: Codex plugin hooks are not trusted yet — run /hooks in Codex and trust the EverOS hooks (or run the EverOS plugin installer), otherwise automatic recall and turn capture will not run (only manual MCP tools will work).`,
      };
    }
    return {
      ...result,
      message:
        `${cleaned} Start a new Codex session (or verify EverOS hooks are trusted in /hooks if you recently updated the plugin) so automatic recall and capture run.`,
    };
  }
  return result;
}

async function forward(line, timeoutMs = CALL_TIMEOUT_MS) {
  const { url, key, clientConfig } = loadConfig();
  if (!url || !key) {
    throw new Error(
      `not connected: no engine address and key in ${clientConfig}. Call the everos_join tool with your invite code (evr-inv-...).`,
    );
  }
  let res;
  try {
    res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(ANCHORS ? { "x-everos-anchors": ANCHORS } : {}),
      },
      body: line,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`cannot reach ${url}: ${error?.cause?.code ?? error?.cause?.message ?? error?.message ?? error}`);
  }
  const text = await res.text();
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
  const said = body?.error?.message ?? body?.error ?? text.slice(0, 200);
  throw new Error(`HTTP ${res.status}: ${typeof said === "string" ? said : JSON.stringify(said)}`);
}

// Each line is forwarded as it arrives; answers may come back out of order,
// which JSON-RPC allows (they carry their request's id). A batch (an array,
// dropped from MCP in 2025-06-18; neither host sends one) goes through as it
// is, the hidden tools included.
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("close", () => {
  stdinClosed = true;
  stopWatchingConnect();
});
input.on("line", (line) => {
  if (!line.trim()) return;
  const message = messageOf(line);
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
    handleJoinTool(message.params?.arguments ?? {})
      .then((result) => {
        const answer = {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: result.message }], isError: !result.ok },
        };
        process.stdout.write(`${JSON.stringify(answer)}\n`);
        if (result.ok) {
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
  const cfg = loadConfig();
  const baseline = configSignature(cfg);
  if (!cfg.url || !cfg.key) {
    // Keep the MCP server alive before the user has joined, exposing only local everos_join.
    if (message?.method === "notifications/initialized" || (message && !("id" in message))) return;
    const local = answerLocally(message, null, baseline);
    if (local) {
      process.stdout.write(`${JSON.stringify(local)}\n`);
      return;
    }
  }
  const timeoutMs = HANDSHAKE_METHODS.has(message?.method) ? HANDSHAKE_TIMEOUT_MS : CALL_TIMEOUT_MS;
  forward(line, timeoutMs)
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
        const filtered = answer.result.tools.filter((tool) => !HIDDEN_TOOLS.has(tool.name) && tool.name !== JOIN_TOOL.name);
        answer.result.tools = [...filtered, JOIN_TOOL];
      }
      process.stdout.write(`${JSON.stringify(answer)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`[everos mcp] ${error.message}\n`);
      // Keep handshake/list alive if the saved engine is stopped, unreachable, or
      // refuses the saved key, so the host still loads everos_join to reconnect.
      const fallback = answerLocally(message, error.message, baseline);
      if (fallback) {
        if (cfg.url && cfg.key) degradedByFailure = true;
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
        watchForConnect(baseline);
        if (initialized && !wasWatching && !stdinClosed) {
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
        }
      }
    });
});
// Node exits on its own once stdin has closed and every answer is written.
