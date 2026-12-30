#!/usr/bin/env node
import { loadedVersion } from "./hooks/scripts/lib/installation.js";
import { inspectAutomation } from "./hooks/scripts/lib/automation.js";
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
 * A call with no explicit project names the directory it was started for, as the
 * anchors a session from there carries (`X-EverOS-Anchors`: the normalised
 * origin remote and the checkout's top level, each percent-encoded,
 * comma-separated): a collab tool called without a project takes that
 * directory's project. The directory is CLAUDE_PROJECT_DIR, else the working
 * directory; one inside this plugin (Codex starts the server here) names none.
 *
 * stdout carries answers only; diagnostics go to stderr.
 */
import { publicJoinResult } from "./hooks/scripts/lib/onboarding-api.js";
import { PERSONAL_SEARCH_GUIDANCE, SEARCH_SCHEMA, searchInput } from "./hooks/scripts/lib/search.js";
import fs from "node:fs";
import { mcpContext } from "./hooks/scripts/lib/mcp-context.js";
import { mcpClient } from "./hooks/scripts/lib/mcp-client.js";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { authorizeTool, isSubagentAllowedTool, toolPrivacyChanged, toolPrivacySnapshot } from "./hooks/scripts/lib/tool-access.js";
import { projectToolInput } from "./hooks/scripts/lib/project-tools.js";
import { resolveAnchors } from "./hooks/scripts/lib/anchors.js";
import { loadConfig, resolvePromptLang } from "./hooks/scripts/lib/config.js";
import { hostLocale } from "./hooks/scripts/lib/host-input.js";
import { forwardMcp, isMissingCallingSession, mcpFailure } from "./hooks/scripts/lib/mcp-transport.js";
import { MEMORY_FEEDBACK } from "./hooks/scripts/lib/feedback.js";
import { AGENT_NAME } from "./hooks/scripts/lib/constants.js";
import { switchPrompts } from "./hooks/scripts/lib/switch-prompt.js";
import { JOIN_TOOL, SCOPE_TOOL, SESSION_PROJECT_TOOL } from "./hooks/scripts/lib/onboarding-tools.js";
import { chooseRecording, assignCurrentConversation, afterProjectRead } from "./hooks/scripts/lib/onboarding-outcome.js";
import { prepareProjectUse, repairMissingBridgeSession, useAnchors } from "./hooks/scripts/lib/invoke.js";
import { resumePairing } from "./hooks/scripts/lib/pairing-worker.js";
import { onboarding, joinInstructions } from "./hooks/scripts/lib/connect.js";
import { isWorkspaceTool, PROJECT_TOOLS, runWorkspaceTool, STATUS_TOOL } from "./hooks/scripts/lib/workspace.js";
import { includesCredential } from "./hooks/scripts/lib/credentials.js";
import { connectionKey, consumeSubagentBridgeCall, readStateDetail, toolRefreshFile } from "./hooks/scripts/lib/state.js";
import { existingAbsDir, isInsideDir } from "./hooks/scripts/lib/local-identity.js";
import { handleInvitation } from "./hooks/scripts/lib/handle-invitation.js";

const projectTools = mcpClient.projectTool ? PROJECT_TOOLS.map(mcpClient.projectTool) : PROJECT_TOOLS;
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

const { callerSession, callerTurn } = mcpContext;

function rejectTool(id, text) {
  const result = { isError: true, content: [{ type: "text", text }] };
  process.stdout.write(JSON.stringify({ jsonrpc:"2.0", id, result }) + "\n");
}

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));

function usableWorkspaceDir(candidate) {
  const valid = existingAbsDir(candidate);
  if (!valid) return null;
  return isInsideDir(PLUGIN_ROOT, valid) ? null : valid;
}

function resolveJoinCwd(args, meta) {
  return (
    usableWorkspaceDir(args?.cwd) ??
    mcpContext.workspace(meta, usableWorkspaceDir) ??
    usableWorkspaceDir(mcpContext.directory()) ??
    usableWorkspaceDir(process.cwd()) ??
    null
  );
}

function projectAnchors() {
  const dir = path.resolve(mcpContext.directory() || process.cwd());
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

const readConfig = () => loadConfig(process.env, { readOnly: true });

function configSignature(cfg = readConfig()) {
  return `${cfg.url ?? ""}\0${cfg.key ?? ""}\0${connectionKey(cfg) ?? ""}`;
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
  return mcpFailure(reason) === "unavailable";
}

/**
 * When the engine is temporarily down, probe tools/list with bounded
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
    const cfg = readConfig();
    if (!cfg.url || !cfg.key || configSignature(cfg) !== baseline) {
      stopRecoveryProbe();
      return;
    }
    const abort = new AbortController();
    recoveryAbort = abort;
    forward(RECOVERY_PROBE_BODY, HANDSHAKE_TIMEOUT_MS, abort.signal)
      .then((answer) => {
        if (recoveryAbort === abort) recoveryAbort = null;
        if (stdinClosed || !degradedByFailure || configSignature() !== baseline) return;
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
        if (stdinClosed || !degradedByFailure || configSignature() !== baseline) return;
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
      const cfg = readConfig();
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
  if (!reason) return { ...JOIN_TOOL, description: `${JOIN_TOOL.description} ${joinInstructions(readConfig())}` };
  const cause = mcpFailure(reason);
  const hint = cause === "pending"
    ? "Your request is waiting for administrator approval. Continue here after approval without resubmitting the invitation."
    : cause === "rejected"
      ? "The saved key was rejected. Ask for a fresh personal connection code from Settings → Assistant connections for the same identity, or sign in again. Keep invitations for after recovery."
      : cause === "restricted"
        ? "Access is restricted. Check the current identity and permission. Keep the saved connection."
        : "Check the service address and network. Keep the saved connection. Retry after the service is available.";
  return {
    ...JOIN_TOOL,
    description: `${JOIN_TOOL.description} (Saved connection unavailable: ${reason}. ${hint})`,
  };
}

async function answerLocally(message, reason = null, baseline = configSignature()) {
  if (message?.method === "initialize" && "id" in message) {
    initialized = true;
    watchForConnect(baseline, reason);
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "everos", version: loadedVersion },
      },
    };
  }
  if (message?.method === "ping" && "id" in message) {
    return { jsonrpc: "2.0", id: message.id, result: {} };
  }
  if (message?.method === "tools/list" && "id" in message) {
    watchForConnect(baseline, reason);
    const tools = [joinToolFor(reason), STATUS_TOOL];
    // Codex caches the first listing for the lifetime of the conversation.
    // Advertise the local onboarding handlers, never remote capabilities.
    if (mcpClient.chatReview) {
      const projectHistory = await historyTool();
      tools.push(...projectTools.filter(t => t.name === "everos_project_init"));
      if (projectHistory) tools.push(projectHistory.tool);
    }
    return { jsonrpc: "2.0", id: message.id, result: { tools } };
  }
  return null;
}

// Generic MCP client names do not distinguish desktop from the terminal.
let clientInfo, clientLocale;
async function hookReview(config, meta, observed) {
  const trust = await mcpClient.inspectHooks?.(config, clientInfo, mcpContext.workspace(meta, usableWorkspaceDir));
  return inspectAutomation(config, trust, observed);
}

const prompts = switchPrompts(request => process.stdout.write(JSON.stringify(request) + "\n"));

function projectChoice(message) {
  return { id: message.id, review: mcpClient.context?.(message.params._meta)?.projectReview };
}

function askProject({ id, review }, prompt) {
  return prompts.ask(id, prompt, mcpClient.projectDecline, review);
}

let history;
async function historyTool() {
  // A missing optional history bundle must never disable ordinary connection.
  history ??= import("./skills/import-history/scripts/history.mjs")
    .then(({createProjectHistory}) => createProjectHistory({host: AGENT_NAME})).catch(() => null);
  return history;
}

async function handleJoinTool(args, meta, id, sessionId = callerSession(meta)) {
  return handleInvitation(args, {
    switchPrompt: prompt => prompts.ask(id, prompt),
    cwd: resolveJoinCwd(args, meta),
    sessionId,
    hookGuide: async config => (await hookReview(config, meta)).hookGuide,
  });
}

async function forward(line, timeoutMs = CALL_TIMEOUT_MS, externalSignal = null, config = readConfig(), personal = false) {
  const { url, key } = config;
  const target = messageOf(line)?.params?.arguments?.project_id;
  if (!url || !key) {
    throw new Error(onboarding(config));
  }
  return forwardMcp(config, line, useAnchors(target, personal) ? ANCHORS : null, timeoutMs, externalSignal);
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
  if (!message || (message.method === "tools/call" && message.id == null)) return;
  if (prompts.receive(message)) return;
  if (message?.method === "initialize" && !initialized) {
    clientInfo = message.params?.clientInfo;
    clientLocale = hostLocale(clientInfo, message.params);
  }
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
  let access;
  let cfg = readConfig();
  let isSubagentRead = false;
  let effectivePrimary = true;
  let effectiveParents = null;
  let sendSnap = null;
  let sendSid = null;
  let sendTurn = undefined;
  let sessionSid = undefined;
  if (message.method === "tools/call" && message.params) {
    const { name, arguments: args = {}, _meta } = message.params;
    const callSid = callerSession(_meta);
    const callTurn = callerTurn(_meta);
    const bridgeClaim = consumeSubagentBridgeCall(cfg.dataDir, { session: callSid ?? null, tool: name, args });
    if (bridgeClaim?.ambiguous) {
      return rejectTool(
        message.id,
        "EverOS: concurrent calls with identical arguments could not be safely matched to a single session. Retry this request.",
      );
    }
    if (bridgeClaim?.expired) {
      return rejectTool(
        message.id,
        "EverOS: tool authorization expired or conflicted before execution. Retry this request.",
      );
    }
    const effectiveSid = callSid ?? bridgeClaim?.session ?? null;
    sessionSid = callSid ?? (bridgeClaim?.matched && !bridgeClaim.ambiguous && !bridgeClaim.expired
      ? (bridgeClaim.session ?? undefined)
      : undefined);
    const callStateDetail = effectiveSid ? readStateDetail(cfg.dataDir, effectiveSid) : { ok: true, missing: true };
    const isUninitializedSid = Boolean(
      callSid && callStateDetail.ok && callStateDetail.missing && !args?.session && !args?.caller_session_id,
    );
    isSubagentRead = Boolean(
      isSubagentAllowedTool(name) && (bridgeClaim?.matched ? !bridgeClaim.primary : isUninitializedSid),
    );
    effectivePrimary = bridgeClaim?.matched ? bridgeClaim.primary : !isSubagentRead;
    effectiveParents = effectivePrimary
      ? null
      : (bridgeClaim?.parentSession ?? (callSid && !callStateDetail.missing ? [callSid] : null));
    sendSid = effectiveSid;
    sendTurn = callTurn;
    access = authorizeTool(name, args, effectiveSid, cfg, callTurn, {
      primary: effectivePrimary,
      parentSession: effectiveParents,
    });
    if (access.deny) return rejectTool(message.id, access.deny);
  }
  if (message?.method === "tools/call" && message.params?.name === JOIN_TOOL.name && "id" in message) {
    // Use host metadata or an unambiguous PreToolUse bridge claim so single-session
    // metadata-free hosts work while concurrent collisions are rejected above.
    handleJoinTool(message.params?.arguments ?? {}, message.params?._meta ?? null, message.id, sessionSid)
      .then((result) => {
        const answer = {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: result.message }], isError: !result.ok },
        };
        if (result.data && message.params.arguments?.view !== "onboarding") {
          const publicData = publicJoinResult(result.data);
          if (publicData) {
            if (mcpClient.presentStatus) mcpClient.presentStatus(answer.result, publicData);
            else answer.result.structuredContent = { ...publicData,
              ...(result.setup && {setup: result.setup}), ...(result.welcome && {welcome: result.welcome}) };
          }
        }
        process.stdout.write(`${JSON.stringify(answer)}\n`);
        if (result.pending && !["pending_approval", "web_only"].includes(result.data?.status)) {
          watchForConnect();
        } else if (result.ok && result.data?.status === "joined") {
          degradedByFailure = false;
          stopWatchingConnect();
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
        }
      })
      .catch((error) => {
        const answer = {
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: 'EverOS: check the original invitation and application status. No credentials are shown.' }], isError: true },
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
  function withChoice(run) {
    const { name, arguments: args = {}, _meta } = message.params;
    const historyChoice = name === "everos_project_history";
    const localChoice = name === "everos_project_init" &&
      ["discover_local", "link_local", "request_link_local", "unlink_local"].includes(args?.action);
    // Prefer verified in-chat replies. For hosts without turn metadata keep
    // the existing private control. Never retry an explicit cancellation.
    if (mcpClient.chatReview && sessionSid && sendTurn &&
        (historyChoice && ["offer", "preview", "import"].includes(args?.action) ||
         localChoice && (args.action === "link_local" || args.action === "request_link_local" ||
           args.action === "discover_local" && args.confirm))) {
      return mcpClient.chatReview({ name, args, config: cfg, cwd: resolveJoinCwd(args, _meta),
        session: sessionSid, turn: sendTurn }, run);
    }
    return run(prompt => historyChoice || localChoice
      ? askProject(projectChoice(message), prompt) : prompts.ask(message.id, prompt));
  }
  if (message?.method === "tools/call") {
    const { name, arguments: args = {}, _meta } = message.params ?? {};
    if (name === SCOPE_TOOL.name || name === SESSION_PROJECT_TOOL.name || name === "everos_project_history") {
      if (!("id" in message)) return;
      cfg = loadConfig();
      let output;
      try {
        if (name === SESSION_PROJECT_TOOL.name) {
          output = await assignCurrentConversation(args, {
            config: cfg, hostSessionId: sessionSid, cwd: resolveJoinCwd({}, _meta),
          });
        } else if (name === SCOPE_TOOL.name) {
          output = await chooseRecording(args, cfg, prompt => prompts.ask(message.id, prompt));
        } else {
          const tool = await historyTool();
          if (tool) {
            output = await withChoice(async askPerson => {
              const data = await tool.run(args, { requestId: message.id, sessionId: sessionSid, askPerson });
              if (!includesCredential(data)) return { ok: data.ok, text: JSON.stringify(data) };
            });
          }
        }
      } catch { /* History and consent errors must never contain the original input. */ }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
        content: [{type:"text", text:output?.text ?? "Could not verify this request. Check progress before retrying."}], isError:!output?.ok
      } }) + "\n");
      return;
    }
    if (effectivePrimary && name !== "everos_status") {
      cfg = loadConfig();
    }
    const prePrepareSig = configSignature(cfg);
    const prePrepareSnap = (sendSid || effectiveParents)
      ? toolPrivacySnapshot(cfg.dataDir, sendSid, {
          primary: effectivePrimary, parentSession: effectiveParents, connection: connectionKey(cfg),
        })
      : null;
    const ready = await prepareProjectUse({
      config: cfg, tool: name, args, session: sendSid, turn: sendTurn,
      signal: AbortSignal.timeout(6000),
      // Independent-ID uninitialized subagents and PreToolUse-claimed subagents
      // must never trigger application resumption or mutate parent state.
      primary: effectivePrimary,
      parentSession: effectiveParents,
    });
    cfg = ready.config;
    access = ready.access;
    if (access.deny || ready.pending) return rejectTool(message.id, access.deny || ready.pending);
    if (prePrepareSnap && configSignature(cfg) === prePrepareSig) {
      const afterPrepareSnap = toolPrivacySnapshot(cfg.dataDir, sendSid, {
        primary: effectivePrimary, parentSession: effectiveParents, connection: connectionKey(cfg),
      });
      if (toolPrivacyChanged(prePrepareSnap, afterPrepareSnap)) {
        return rejectTool(message.id, "EverOS: session privacy settings changed. Retry this request.");
      }
    }
  }
  if (message.method === "tools/call" && cfg.key && message.params) {
    // A host can call this bridge without running PreToolUse. Recheck against
    // the real conversation before allowing a write or adding a session ID.
    const { name, arguments: args = {} } = message.params;
    const scope = access.project
      ? projectToolInput(name, args, sendSid, cfg, {
          primary: effectivePrimary,
          parentSession: effectiveParents,
        })
      : {};
    if (scope.deny) return rejectTool(message.id, scope.deny);
    if (scope.updatedInput) message.params.arguments = scope.updatedInput;
  }
  if (message?.method === "tools/call" && isWorkspaceTool(message.params?.name)) {
    if (!("id" in message)) return;
    const args = message.params.arguments ?? {};
    const result = await withChoice((ask, target = args) => runWorkspaceTool(message.params.name, target, {
      config: cfg, cwd: resolveJoinCwd(args, message.params._meta), ask,
      locale: hostLocale(message.params) ?? clientLocale,
      sessionId: sessionSid ?? sendSid ?? undefined,
      primary: effectivePrimary,
      parentSession: effectiveParents,
      readHooks: (observed, current) => hookReview(current, message.params._meta, observed),
    }));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id,
      result: { content: [{ type: "text", text: result.text }], isError: !result.ok } }) + "\n");
    return;
  }
  const baseline = configSignature(cfg);
  if (!cfg.url || !cfg.key) {
    // Keep the MCP server alive before the user has joined, exposing local connection tools.
    if (message?.method === "notifications/initialized" || (message && !("id" in message))) return;
    const local = await answerLocally(message, null, baseline);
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
  }
  if (message.method === "tools/call" && message.params) {
    // Host metadata can include unrelated workspaces. It stays on this machine.
    const { _meta, ...params } = message.params;
    line = JSON.stringify({ ...message, params });
  }
  if (message?.method === "tools/call" && message.params && (sendSid || effectiveParents)) {
    const preSendAccess = authorizeTool(
      message.params.name,
      message.params.arguments ?? {},
      sendSid,
      cfg,
      sendTurn,
      { primary: effectivePrimary, parentSession: effectiveParents },
    );
    if (preSendAccess.deny) return rejectTool(message.id, preSendAccess.deny);
    sendSnap = toolPrivacySnapshot(cfg.dataDir, sendSid, {
      primary: effectivePrimary, parentSession: effectiveParents, connection: connectionKey(cfg),
    });
  }
  const timeoutMs = HANDSHAKE_METHODS.has(message?.method) ? HANDSHAKE_TIMEOUT_MS : CALL_TIMEOUT_MS;
  const omitAnchors = Boolean(
    access?.personal
    || (isSubagentRead && message?.method === "tools/call" && message.params?.name === "memory_search" && !message.params?.arguments?.project_id),
  );
  forward(line, timeoutMs, null, cfg, omitAnchors)
    .then(async (answer) => {
      if (degradedByFailure) {
        degradedByFailure = false;
        stopWatchingConnect();
        if (initialized && message?.method !== "tools/list" && !stdinClosed) {
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`);
        }
      }
      if (answer === null) return;
      if (
        message?.method === "tools/call"
        && effectivePrimary
        && sendSid
        && answer?.result?.isError
        && Array.isArray(answer.result.content)
        && isMissingCallingSession({
          ok: false,
          text: answer.result.content.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n").trim(),
        })
      ) {
        const preRepairOk = configSignature(readConfig()) === baseline && (
          !sendSnap || !toolPrivacyChanged(sendSnap, toolPrivacySnapshot(cfg.dataDir, sendSid, {
            primary: true, connection: connectionKey(cfg),
          }))
        );
        if (preRepairOk) {
          const repaired = await repairMissingBridgeSession({
            config: cfg,
            tool: message.params.name,
            args: message.params.arguments,
            hostSessionId: sendSid,
            cwd: resolveJoinCwd(message.params.arguments, message.params._meta),
            signal: AbortSignal.timeout(timeoutMs),
            expectedPrivacyGen: sendSnap?.[0]?.privacyGen ?? null,
          });
          if (repaired.deny) return rejectTool(message.id, repaired.deny);
          if (repaired.privacyChanged) {
            return rejectTool(message.id, "EverOS: session privacy settings changed. Retry this request.");
          }
          if (repaired.repaired && repaired.updatedInput) {
            const postRepairSnap = toolPrivacySnapshot(cfg.dataDir, sendSid, {
              primary: true, connection: connectionKey(cfg),
            });
            const repairStillSame = configSignature(readConfig()) === baseline
              && (!sendSnap || (
                postRepairSnap[0]?.privacyGen === sendSnap[0]?.privacyGen
                && !toolPrivacyChanged(sendSnap, postRepairSnap)
              ));
            if (!repairStillSame) {
              return rejectTool(message.id, "EverOS: session privacy settings changed. Retry this request.");
            }
            message.params.arguments = repaired.updatedInput;
            const { _meta: _ignored, ...retryParams } = message.params;
            const retryLine = JSON.stringify({ ...message, params: retryParams });
            sendSnap = postRepairSnap;
            answer = await forward(retryLine, timeoutMs, null, cfg, omitAnchors);
            if (answer === null) return;
          }
        }
      }
      if (message?.method === "tools/call" && sendSnap) {
        const isWriteCall = !isSubagentAllowedTool(message.params.name);
        const writeVerifyHint = "EverOS: session privacy or connection changed while this write was in flight. Verify whether it took effect before retrying.";
        if (configSignature(readConfig()) !== baseline) {
          return rejectTool(message.id, isWriteCall ? writeVerifyHint : "Connection changed. Retry the request.");
        }
        const postAccess = authorizeTool(
          message.params.name,
          message.params.arguments ?? {},
          sendSid,
          cfg,
          sendTurn,
          { primary: effectivePrimary, parentSession: effectiveParents },
        );
        const postSnap = toolPrivacySnapshot(cfg.dataDir, sendSid, {
          primary: effectivePrimary, parentSession: effectiveParents, connection: connectionKey(cfg),
        });
        if (postAccess.deny || toolPrivacyChanged(sendSnap, postSnap)) {
          return rejectTool(
            message.id,
            isWriteCall
              ? writeVerifyHint
              : (postAccess.deny ?? "EverOS: session privacy settings changed. Retry this request."),
          );
        }
      }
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
        const filtered = answer.result.tools.filter((tool) => !HIDDEN_TOOLS.has(tool.name) && ![JOIN_TOOL.name,SCOPE_TOOL.name,SESSION_PROJECT_TOOL.name,"everos_project_history"].includes(tool.name) && !isWorkspaceTool(tool.name));
        if (!stdinClosed) watchForProject(filtered.some(tool => tool.name === "board") ? null : toolRefreshFile(cfg.dataDir));
        const lang = resolvePromptLang(cfg.lang, hostLocale(message.params) ?? clientLocale);
        const guidance = MEMORY_FEEDBACK[lang].tools;
        for (const tool of filtered) {
          if (tool.name === "memory_search") {
            tool.inputSchema = SEARCH_SCHEMA;
            tool.description = [PERSONAL_SEARCH_GUIDANCE, tool.description, guidance].filter(Boolean).join(" ");
          } else if (tool.name === "read" || tool.name === "current" || tool.name === "navigation") {
            tool.description = [tool.description, guidance].filter(Boolean).join(" ");
          }
        }
        const projectHistory = await historyTool();
        answer.result.tools = [...filtered, JOIN_TOOL, STATUS_TOOL, SCOPE_TOOL, SESSION_PROJECT_TOOL, ...projectTools, ...(projectHistory ? [projectHistory.tool] : [])];
      }
      if (message?.method === "tools/call" && effectivePrimary && !answer.result?.isError && Array.isArray(answer.result?.content) &&
          message.params?.arguments?.project_id) {
        const id = message.params.arguments?.project_id;
        const value = answer.result.structuredContent ?? answer.result.content[0]?.text;
        const note = await afterProjectRead(cfg, id, sendSid, message.params.name,
          value, message.params.arguments).catch(() => null);
        if (note?.introduction && !includesCredential(note)) {
          answer.result.content.push({type:"text", text:JSON.stringify(note)});
          if (answer.result.structuredContent && typeof answer.result.structuredContent === "object" &&
              !Array.isArray(answer.result.structuredContent)) answer.result.structuredContent.welcome = note;
        }
      }
      process.stdout.write(`${JSON.stringify(answer)}\n`);
    })
    .catch(async (error) => {
      process.stderr.write(`[everos mcp] ${error.message}\n`);
      if (
        message?.method === "tools/call"
        && "id" in message
        && error?.code === "EVEROS_CONNECTION_CHANGED"
        && !isSubagentAllowedTool(message.params?.name)
      ) {
        return rejectTool(
          message.id,
          "EverOS: session privacy or connection changed while this write was in flight. Verify whether it took effect before retrying.",
        );
      }
      // Keep handshake/list alive if the saved engine is stopped, unreachable, or
      // refuses the saved key, so the host still loads everos_join to reconnect.
      if (cfg.url && cfg.key && message && "id" in message && HANDSHAKE_METHODS.has(message.method)) {
        degradedByFailure = true;
      }
      const fallback = await answerLocally(message, error.message, baseline);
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
