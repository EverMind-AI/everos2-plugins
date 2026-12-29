import { captureEnabled, requiresTranscriptFloor } from "./hooks/scripts/lib/session-policy.js";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "./hooks/scripts/lib/config.js";
import { parseCommand, runCommand } from "./hooks/scripts/lib/commands.js";
import { consumePrivateInput, consumeProjectReply, invitationForAssistant, privateInput } from "./hooks/scripts/lib/private-input.js";
import { deadline } from "./hooks/scripts/lib/memory-api.js";
import {
  compactionMessage,
  firstCleanupStartIndex,
} from "./hooks/scripts/lib/generic-transcript.js";
import { extractText, parseTimestampMs } from "./hooks/scripts/lib/generic-turn.js";
import { handoffPrompt, parseHandoffPrompt, parseHandoffRequest, sessionNotice, verifiedHandoff } from "./hooks/scripts/lib/notice.js";
import { recall } from "./hooks/scripts/lib/recall.js";
import { finishRecording, recordLive } from "./hooks/scripts/lib/recording.js";
import { connectionKey, engineSessionIdFor, pruneState, readStateDetail, recordTurnAuth } from "./hooks/scripts/lib/state.js";
import { checkToolAllowed, isEverosToolName, isSubagentAllowedTool, normalizeToolName } from "./hooks/scripts/lib/tool-guard-core.js";
import { hostLocale } from "./hooks/scripts/lib/host-input.js";
import { executeNativeTool, nativeTools } from "./hooks/scripts/lib/native-tools.js";
import { buildZodArgs } from "./hooks/scripts/lib/zod-schema.js";
import {
  clearSessionBuffer,
  clearTurnBuffer,
  recordCompaction,
  replaceHistoryMessages,
  recordSessionMessage,
  scanCompactions,
  turnToTaggedMessages,
} from "./hooks/scripts/lib/transcript.js";
import {
  AGENT_NAME,
  COMMAND_DEADLINE_MS,
  CAPTURE_DEADLINE_MS,
} from "./hooks/scripts/lib/constants.js";

const CONTROL_DESCRIPTIONS = {
  off: "Stop EverOS automatic recall and saving for this session",
  on: "Resume EverOS from the next message, without uploading the off period",
  personal: "Keep this session in personal memory, without moving an existing team session",
  profile: "List, select, add or remove saved EverOS connections",
    confirm: "Confirm a changed identity",
  web: "Open EverOS or confirm a browser sign-in with six digits",
  status: "Show this session's EverOS connection, destination, and upload state",
  sync: "Explicitly upload this session's full local history: [project] or --personal",
};

// OpenCode v1 has no consumed/stop result for a command hook. Rejecting the
// hook stops before prompting. v1.19.5 hides arbitrary error text, so the
// explicit TUI toast below carries the result; the HTTP command response is
// still a generic error. There is no success-shaped cancellation in this SDK.
class EverosCommandResult extends Error {
  constructor(message) {
    super(message);
    this.name = "EverosCommandResult";
  }
}

/**
 * Resolve the host OpenCode runtime's Zod instance (`@opencode-ai/plugin` `tool.schema`
 * or `zod`) so `tool.<name>.args` uses the exact Zod version expected by OpenCode's
 * `toJSONSchema()` loader. Returns `null` when unavailable so we never pass plain JSON
 * Schema objects that would crash OpenCode plugin loading.
 */
async function resolveHostZod(pluginCtx) {
  if (pluginCtx?.zod && typeof pluginCtx.zod.string === "function") return pluginCtx.zod;
  try {
    const mod = await import("@opencode-ai/plugin");
    if (mod?.tool?.schema && typeof mod.tool.schema.string === "function") return mod.tool.schema;
  } catch { /* fallback below */ }
  try {
    const mod = await import("zod");
    const z = mod?.z ?? mod?.default;
    if (z && typeof z.string === "function") return z;
  } catch { /* fallback below */ }
  try {
    const toolPath = path.join(os.homedir(), ".config", "opencode", "node_modules", "@opencode-ai", "plugin", "dist", "tool.js");
    const mod = await import(pathToFileURL(toolPath).href);
    if (mod?.tool?.schema && typeof mod.tool.schema.string === "function") return mod.tool.schema;
  } catch { /* unavailable */ }
  return null;
}

/**
 * EverOS 2.0 native OpenCode plugin (zero bundled dependencies, Node 20+ ESM).
 *
 * Hooks wired:
 * - `chat.message`: captures user prompts & runs `/everos:*` commands
 * - `experimental.chat.system.transform`: injects session notice + recalled EverOS memory
 * - `tool.execute.before`: enforces `/everos:personal`, scope isolation, and fail-closed guard
 * - `event`: captures completed turns on `session.idle`, records compaction & resets ledger on
 *   `session.compacted`, seals on `session.compacted` / `session.deleted`
 * - `tool`: exposes the full consolidated EverOS native toolset (`everos_join`, `everos_status`,
 *   `everos_project_init`, `everos_connector`, `everos_memory_*`, `everos_read`, `everos_project_context`,
 *   `everos_board`, `everos_current`, `everos_decide`, `everos_push`, `everos_wiki_create`,
 *   `everos_task`, `everos_task_handoff`, `everos_task_deliver`)
 */
export const EverosPlugin = async (pluginCtx = {}) => {
  const baseCwd = pluginCtx.directory ?? pluginCtx.worktree ?? process.cwd();
  const clientApi = pluginCtx.client ?? null;
  const MAX_SESSION_STATE = 200;
  const MAX_ANCESTOR_DEPTH = 8;
  const ROLE_QUERY_TIMEOUT_MS = 2000;
  const PARENT_KEYS = ["parentID", "parent_id", "parentSessionID", "parent_session_id"];
  const UNRESOLVED_PARENT = Symbol("unresolved");
  const sessionState = new Map();
  const subagentSessions = new Map(); // sessionId -> parentSessionId | null | UNRESOLVED_PARENT
  const primarySessions = new Set();
  const inFlightRoleQueries = new Map();
  const inFlightCaptures = new Map(); // sessionId -> Set<Promise>
  const inFlightDeletes = new Map(); // sessionId -> Promise
  const terminatedSessions = new Set(); // bounded tombstone set of deleted sessionIds
  const MAX_TERMINATED_SESSIONS = 512;

  const markTerminated = (sessionId) => {
    terminatedSessions.delete(sessionId);
    terminatedSessions.add(sessionId);
    while (terminatedSessions.size > MAX_TERMINATED_SESSIONS) {
      const oldest = terminatedSessions.values().next().value;
      terminatedSessions.delete(oldest);
    }
  };

  const isEquivalentLegacyMigration = (beforeCfg, afterCfg) => {
    if (!(
      beforeCfg?.url && beforeCfg.key
      && beforeCfg.clientConfig && afterCfg?.clientConfig
      && beforeCfg.clientConfig !== afterCfg.clientConfig
      && afterCfg.clientConfig === afterCfg.globalFile
    )) return false;
    try {
      const beforeParts = JSON.parse(connectionKey(beforeCfg));
      const afterParts = JSON.parse(connectionKey(afterCfg));
      return Array.isArray(beforeParts) && Array.isArray(afterParts)
        && beforeParts[0] === afterParts[0]
        && (beforeParts[2] ?? null) === (afterParts[2] ?? null)
        && beforeParts[3] === afterParts[3]
        && (beforeParts[4] ?? null) === (afterParts[4] ?? null);
    } catch {
      return false;
    }
  };

  const trackCapture = (sessionId, promise) => {
    let set = inFlightCaptures.get(sessionId);
    if (!set) {
      set = new Set();
      inFlightCaptures.set(sessionId, set);
    }
    set.add(promise);
    promise.finally(() => {
      set.delete(promise);
      if (set.size === 0) inFlightCaptures.delete(sessionId);
    }).catch(() => {});
    return promise;
  };

  const nonEmptyId = (value) => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed && trimmed !== "unknown" && trimmed !== "default" ? trimmed : null;
  };

  const hasMalformedParentField = (info) => {
    if (!info || typeof info !== "object") return false;
    return PARENT_KEYS.some((key) => {
      if (!(key in info)) return false;
      const value = info[key];
      return value !== null && value !== undefined && typeof value !== "string";
    });
  };

  const parentSessionOf = (info) => nonEmptyId(
    info?.parentID ?? info?.parent_id ?? info?.parentSessionID ?? info?.parent_session_id,
  );

  async function withTimeout(promiseFactory, timeoutMs, label) {
    if (timeoutMs <= 0) throw new Error(`${label} timed out`);
    let work;
    try {
      work = Promise.resolve(promiseFactory());
    } catch (error) {
      work = Promise.reject(error);
    }
    let timer;
    try {
      return await Promise.race([
        work,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const rememberSessionKind = (sessionId, isSubagent, parentId = UNRESOLVED_PARENT) => {
    if (!sessionId || sessionId === "default") return;
    if (isSubagent) {
      primarySessions.delete(sessionId);
      const existing = subagentSessions.has(sessionId) ? subagentSessions.get(sessionId) : UNRESOLVED_PARENT;
      let nextParent = existing;
      if (typeof parentId === "string" && parentId) {
        nextParent = parentId;
      } else if (parentId === null && existing === UNRESOLVED_PARENT) {
        nextParent = null;
      }
      subagentSessions.delete(sessionId);
      subagentSessions.set(sessionId, nextParent);
      if (subagentSessions.size > MAX_SESSION_STATE) {
        const oldest = subagentSessions.keys().next().value;
        if (oldest !== undefined) subagentSessions.delete(oldest);
      }
      return;
    }
    subagentSessions.delete(sessionId);
    primarySessions.delete(sessionId);
    primarySessions.add(sessionId);
    if (primarySessions.size > MAX_SESSION_STATE) {
      const oldest = primarySessions.values().next().value;
      if (oldest !== undefined) primarySessions.delete(oldest);
    }
  };

  const directSubagentInfo = (input) => {
    if (!input || typeof input !== "object") return null;
    const parentId = parentSessionOf(input) ?? parentSessionOf(input.session);
    const flagged = input.primary === false || input.isSubagent === true || input.is_subagent === true
      || Boolean(input.agent_id) || Boolean(input.subagent_id)
      || Boolean(parentId);
    return flagged ? { isSubagent: true, parentId } : null;
  };

  async function queryDirectRole(sessionId, deadlineAt = Date.now() + ROLE_QUERY_TIMEOUT_MS) {
    if (!sessionId || sessionId === "default") return { role: "primary", parentId: null, unresolved: false };
    if (subagentSessions.has(sessionId)) {
      const cachedParent = subagentSessions.get(sessionId);
      if (cachedParent !== UNRESOLVED_PARENT || typeof clientApi?.session?.get !== "function") {
        return { role: "subagent", parentId: typeof cachedParent === "string" ? cachedParent : null, unresolved: false };
      }
    } else if (primarySessions.has(sessionId)) {
      return { role: "primary", parentId: null, unresolved: false };
    } else if (typeof clientApi?.session?.get !== "function") {
      return { role: "primary", parentId: null, unresolved: false };
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      if (subagentSessions.has(sessionId)) {
        const p = subagentSessions.get(sessionId);
        return { role: "subagent", parentId: typeof p === "string" ? p : null, unresolved: p === UNRESOLVED_PARENT };
      }
      return { role: "unknown", parentId: null, unresolved: true };
    }
    if (inFlightRoleQueries.has(sessionId)) {
      try {
        return await withTimeout(() => inFlightRoleQueries.get(sessionId), remainingMs, "OpenCode session lookup");
      } catch {
        if (subagentSessions.has(sessionId)) {
          const p = subagentSessions.get(sessionId);
          return { role: "subagent", parentId: typeof p === "string" ? p : null, unresolved: p === UNRESOLVED_PARENT };
        }
        return { role: "unknown", parentId: null, unresolved: true };
      }
    }
    let query;
    query = Promise.resolve()
      .then(async () => {
        const budget = Math.min(ROLE_QUERY_TIMEOUT_MS, Math.max(1, deadlineAt - Date.now()));
        const res = await withTimeout(
          () => clientApi.session.get({ path: { id: sessionId }, signal: deadline(budget) }),
          budget,
          "OpenCode session lookup",
        );
        const hasDataEnvelope = Boolean(res && typeof res === "object" && Object.prototype.hasOwnProperty.call(res, "data"));
        const info = hasDataEnvelope ? res.data : res;
        const returnedId = nonEmptyId(info?.id ?? info?.sessionID ?? info?.sessionId);
        const hasParentKey = Boolean(info && typeof info === "object" && PARENT_KEYS.some((k) => k in info));
        const hasRoleShape = Boolean(
          info && typeof info === "object" && !Array.isArray(info) && (returnedId || hasParentKey),
        );
        if (!hasRoleShape || res?.error || hasMalformedParentField(info) || (returnedId && returnedId !== sessionId)) {
          if (subagentSessions.has(sessionId)) {
            const p = subagentSessions.get(sessionId);
            return { role: "subagent", parentId: typeof p === "string" ? p : null, unresolved: p === UNRESOLVED_PARENT };
          }
          return { role: "unknown", parentId: null, unresolved: true };
        }
        const parentId = parentSessionOf(info);
        if (parentId) {
          rememberSessionKind(sessionId, true, parentId);
          return { role: "subagent", parentId, unresolved: false };
        }
        if (subagentSessions.has(sessionId)) {
          rememberSessionKind(sessionId, true, null);
          const p = subagentSessions.get(sessionId);
          return { role: "subagent", parentId: typeof p === "string" ? p : null, unresolved: false };
        }
        // OpenCode SDK 1.18+ omits parentID on root primary sessions; cache whenever
        // session.get returned the matching session id without a parent.
        if (returnedId === sessionId || hasParentKey) {
          rememberSessionKind(sessionId, false);
        }
        return { role: "primary", parentId: null, unresolved: false };
      })
      .catch(() => {
        if (subagentSessions.has(sessionId)) {
          const p = subagentSessions.get(sessionId);
          return { role: "subagent", parentId: typeof p === "string" ? p : null, unresolved: p === UNRESOLVED_PARENT };
        }
        return { role: "unknown", parentId: null, unresolved: true };
      })
      .finally(() => {
        if (inFlightRoleQueries.get(sessionId) === query) {
          inFlightRoleQueries.delete(sessionId);
        }
      });
    inFlightRoleQueries.set(sessionId, query);
    return query;
  }

  async function resolveAncestorChain(sessionId, firstParent, deadlineAt = Date.now() + ROLE_QUERY_TIMEOUT_MS) {
    if (!firstParent) return { chain: null, unresolved: false };
    const chain = [];
    const seen = new Set([sessionId]);
    let cur = firstParent;
    let unresolved = false;
    while (cur && chain.length < MAX_ANCESTOR_DEPTH && !seen.has(cur)) {
      seen.add(cur);
      chain.push(cur);
      const next = await queryDirectRole(cur, deadlineAt);
      if (next.role === "unknown" || next.unresolved) {
        unresolved = true;
        break;
      }
      cur = next.parentId;
    }
    if (cur && !seen.has(cur)) unresolved = true;
    return { chain: chain.length ? chain : null, unresolved };
  }

  async function resolveSessionRole(sessionId, input, { withParents = false } = {}) {
    const deadlineAt = Date.now() + ROLE_QUERY_TIMEOUT_MS;
    const direct = directSubagentInfo(input);
    if (direct) {
      rememberSessionKind(sessionId, true, direct.parentId ?? UNRESOLVED_PARENT);
      if (!withParents) return { role: "subagent", isSubagent: true, parentSession: null, unresolved: false };
      let firstParent = direct.parentId;
      let unresolved = false;
      if (!firstParent) {
        const resolved = await queryDirectRole(sessionId, deadlineAt);
        firstParent = resolved.parentId;
        unresolved = Boolean(resolved.unresolved);
      }
      const walked = await resolveAncestorChain(sessionId, firstParent, deadlineAt);
      return {
        role: "subagent",
        isSubagent: true,
        parentSession: walked.chain,
        unresolved: Boolean(unresolved || walked.unresolved),
      };
    }
    const resolved = await queryDirectRole(sessionId, deadlineAt);
    if (resolved.role === "subagent") {
      if (!withParents) return { role: "subagent", isSubagent: true, parentSession: null, unresolved: false };
      const walked = await resolveAncestorChain(sessionId, resolved.parentId, deadlineAt);
      return {
        role: "subagent",
        isSubagent: true,
        parentSession: walked.chain,
        unresolved: Boolean(resolved.unresolved || walked.unresolved),
      };
    }
    if (resolved.role === "unknown") {
      return { role: "unknown", isSubagent: false, parentSession: null, unresolved: true };
    }
    return { role: "primary", isSubagent: false, parentSession: null, unresolved: false };
  }

  async function isConfirmedPrimarySession(sessionId, input) {
    return (await resolveSessionRole(sessionId, input, { withParents: false })).role === "primary";
  }

  const getCtx = (sessionId) => {
    const id = sessionId || "default";
    let entry = sessionState.get(id);
    if (entry) {
      // Refresh LRU position
      sessionState.delete(id);
      sessionState.set(id, entry);
      return entry;
    }
    entry = { noticed: false, lastPrompt: "", lastPromptSig: "", lastTurnId: null, lastRecalledSig: "", pendingContext: [], turnSeq: 0, msgSeq: 0 };
    sessionState.set(id, entry);
    if (sessionState.size > MAX_SESSION_STATE) {
      const oldest = sessionState.keys().next().value;
      if (oldest !== undefined) sessionState.delete(oldest);
    }
    return entry;
  };

  const debug = (msg) => {
    if (loadConfig(process.env, { readOnly: true }).debug) process.stderr.write(`[everos:opencode] ${msg}\n`);
  };

  async function loadHostHistory(sessionId) {
    if (!clientApi?.session?.messages) throw new Error("OpenCode's complete session history is unavailable; nothing was synced or enabled");
    const res = await withTimeout(
      () => clientApi.session.messages({ path: { id: sessionId }, signal: deadline(CAPTURE_DEADLINE_MS) }),
      CAPTURE_DEADLINE_MS,
      "OpenCode history lookup",
    );
    const items = Array.isArray(res?.data) ? res.data : (Array.isArray(res) ? res : null);
    if (res?.error || !items) throw new Error("OpenCode could not read complete session history; nothing was synced or enabled");
    const normalized = items.map((m) => {
      const id = m.info?.id ?? m.id;
      const ts = parseTimestampMs(m.info?.time?.created ?? m.ts);
      if (!id || ts === undefined) throw new Error("OpenCode history is missing stable message identities or timestamps");
      if (m.info?.role === "assistant" && m.info.summary) {
        return { role: m.info.finish && !m.info.error ? "compaction" : "pending-compaction", id, ts, summary: extractText(m.parts ?? m.content ?? "") };
      }
      return { role: m.info?.role ?? m.role, content: m.parts ?? m.content ?? "", id, turnId: (m.info?.role ?? m.role) === "user" ? id : undefined, ts };
    });
    replaceHistoryMessages(sessionId, normalized);
    return normalized;
  }

  async function finishControl(message, title = "EverOS") {
    try {
      await clientApi?.tui?.showToast?.({
        body: { title, message, variant: "info", duration: 15000 },
        signal: deadline(COMMAND_DEADLINE_MS),
      });
    } catch (error) { debug(`command receipt unavailable: ${error.message}`); }
    throw new EverosCommandResult(message);
  }

  async function executeControl(command, sessionId, text, opts = {}) {
    if (!sessionId || typeof sessionId !== "string") return { stop: "EverOS: the host did not identify this session; no setting was changed." };
    const config = opts.config ?? loadConfig(process.env, { readOnly: true });
    const before = opts.before ?? readStateDetail(config.dataDir, sessionId);
    const beforeConn = opts.beforeConn ?? connectionKey(config);
    const isMutatingPrivacy = ["sync", "on", "personal", "resume"].includes(command.name);
    if (isMutatingPrivacy) {
      const mid = readStateDetail(config.dataDir, sessionId);
      if (before.ok !== mid.ok || (before.state?.privacyGen ?? 0) !== (mid.state?.privacyGen ?? 0)
          || beforeConn !== connectionKey(loadConfig(process.env, { readOnly: true }))) {
        return { stop: "EverOS: command cancelled because the session or connection changed while starting." };
      }
    }
    if (requiresTranscriptFloor(command.name, before)) {
      try {
        await loadHostHistory(sessionId);
      } catch (error) {
        return { stop: `EverOS: ${error.message}.` };
      }
      const after = readStateDetail(config.dataDir, sessionId);
      if (before.ok !== after.ok || (before.state?.privacyGen ?? 0) !== (after.state?.privacyGen ?? 0)
          || beforeConn !== connectionKey(loadConfig(process.env, { readOnly: true }))) {
        return { stop: "EverOS: command cancelled because the session or connection changed while reading history." };
      }
    }
    return runCommand(
      command,
      { session_id: sessionId, cwd: baseCwd, prompt: text, transcript_path: sessionId },
      { config, debug, primary: opts.primary, parentSession: opts.parentSession },
    );
  }


  async function guardHandoff(name, args, sessionId, config) {
    const tool = normalizeToolName(name);
    if (!/^task(?:_|$)/.test(tool)) return;
    const target = parseHandoffPrompt(sessionState.get(sessionId)?.lastPrompt);
    if (!target) return;
    const before = readStateDetail(config.dataDir, sessionId).state?.handoffReceipt;
    if (tool === "task" && args.action === "update" && args.status === "in_progress" &&
        !args.force && !args.owner && args.session === engineSessionIdFor(config.dataDir, sessionId) &&
        args.id === target.task && args.project_id === target.project &&
        before?.project === target.project && before.launch?.task !== target.task) {
      const checked = await verifiedHandoff({ session_id: sessionId, cwd: baseCwd }, config, before, target.task)
        .catch(() => null);
      if (checked) return;
    }
    throw new Error("EverOS：无法确认本会话、项目、本人收件人、待交接状态或持有人，已停止领取。");
  }

  const hostZod = await resolveHostZod(pluginCtx);
  let tools;
  if (hostZod) {
    tools = {};
    for (const def of nativeTools(hostLocale(pluginCtx))) {
      tools[def.name] = {
        description: def.description,
        args: buildZodArgs(hostZod, def.parameters),
        async execute(args, execCtx = {}) {
          const sid = execCtx.sessionID ?? execCtx.sessionId ?? "default";
          const allowedInSubagent = isSubagentAllowedTool(def.name);
          const role = await resolveSessionRole(sid, execCtx, { withParents: allowedInSubagent });
          if (role.role === "unknown") {
            return "EverOS: could not verify this session's role; memory tools are paused until the host responds.";
          }
          if (role.role === "subagent" && allowedInSubagent && role.unresolved) {
            return "EverOS: could not verify parent session privacy; memory tools are paused.";
          }
          await guardHandoff(def.name, args, sid, loadConfig(process.env, { readOnly: true }));
          const res = await executeNativeTool(def.name, args, {
            cwd: execCtx.directory ?? baseCwd,
            hostSessionId: sid,
            signal: execCtx.abort,
            primary: role.role === "primary",
            parentSession: role.parentSession,
          });
          return res.text;
        },
      };
    }
  }

  return {
    ...(tools ? { tool: tools } : {}),

    config: async (config) => {
      config.command ??= {};
      for (const [name, description] of Object.entries(CONTROL_DESCRIPTIONS)) {
        config.command[`everos:${name}`] = { description, template: name === "web" ? "/everos:web $ARGUMENTS" : `everos ${name} $ARGUMENTS`, subtask: false };
      }
      config.skills ??= {};
      const skillsPath = fileURLToPath(new URL("./skills/", import.meta.url));
      config.skills.paths = [...new Set([...(config.skills.paths ?? []), skillsPath])];
    },

    "command.execute.before": async (input = {}) => {
      const name = String(input.command ?? "").replace(/^everos:/, "");
      if (input.command !== `everos:${name}` || !Object.hasOwn(CONTROL_DESCRIPTIONS, name)) return;
      const sessionId = input.sessionID;
      const readOnlyCfg = loadConfig(process.env, { readOnly: true });
      const before = typeof sessionId === "string" && sessionId ? readStateDetail(readOnlyCfg.dataDir, sessionId) : null;
      const beforeConn = connectionKey(readOnlyCfg);
      // Never block /everos:off on an async host session lookup.
      const role = name === "off"
        ? { role: subagentSessions.has(sessionId) ? "subagent" : "primary", isSubagent: subagentSessions.has(sessionId), parentSession: null, unresolved: false }
        : await resolveSessionRole(sessionId, input, { withParents: name === "status" });
      if (name !== "off" && name !== "status" && role.role !== "primary") {
        return finishControl("EverOS: only primary user sessions can change connection, destination, or sync settings.");
      }
      if (name === "status" && (role.role === "unknown" || (role.role === "subagent" && role.unresolved))) {
        return finishControl("EverOS: could not verify this session's role or parent privacy status.");
      }
      const args = String(input.arguments ?? "").trim();
      if (!["sync", "web", "confirm", "profile"].includes(name) && args) return finishControl(`EverOS: Usage: /everos:${name}`);
      const text = `/everos:${name}${args ? ` ${args}` : ""}`;
      const command = parseCommand(text);
      if (!command) return finishControl("EverOS: invalid command.");
      const config = (name === "status" || name === "off" || role.role !== "primary") ? readOnlyCfg : loadConfig();
      const effectiveBeforeConn = isEquivalentLegacyMigration(readOnlyCfg, config)
        ? connectionKey(config)
        : beforeConn;
      const result = await executeControl(command, sessionId, text, {
        config,
        before,
        beforeConn: effectiveBeforeConn,
        primary: role.role === "primary",
        parentSession: role.parentSession,
      });
      return finishControl(result.stop);
    },

    "chat.message": async (input = {}, output = {}) => {
      try {
        const sessionId = input.sessionID ?? input.sessionId ?? "default";
        const text = extractText(output?.parts ?? output?.message?.parts ?? input?.parts ?? input?.content ?? "");
        // Consume only a standalone user request. Never submit the request to
        // the source model, including when verification or the local UI fails.
        const parts = output.parts ?? output.message?.parts ?? input.parts;
        const request = parts?.length === 1 && parts[0].type === "text" &&
          !parts[0].synthetic && !parts[0].ignored && parseHandoffRequest(parts[0].text);
        if (request) {
          let message = "请先核对本人待接手的任务，再用「新会话接手 task:ID」指定一项。原会话未领取。";
          let title = "EverOS";
          try {
            if (nonEmptyId(sessionId) && await isConfirmedPrimarySession(sessionId, input)) {
              const config = loadConfig(process.env, { readOnly: true });
              const before = readStateDetail(config.dataDir, sessionId).state?.handoffReceipt;
              const target = await verifiedHandoff({ session_id: sessionId, cwd: baseCwd }, config, before, request.id);
              if (target) {
                title = `EverOS · ${sessionId}`;
                message = `请在本窗口确认新会话接手。如未弹出选择框，在同目录用 /new 后粘贴：
${handoffPrompt(target)}`;
              } else if (!request.id && before?.ids?.length > 1) {
                title = `EverOS · ${sessionId}`;
                message = "有多项交接，请选择一项，或在「新会话接手」后指定任务编号。";
              }
            }
          } catch { /* Keep the source turn stopped even on connection errors. */ }
          return await finishControl(message, title);
        }
        const earlyCmd = text ? parseCommand(text) : null;
        const isSetupCmd = ["profile", "confirm", "web"].includes(earlyCmd?.name);
        const isPrivateMsg = Boolean(text && (isSetupCmd || (privateInput(text) && !invitationForAssistant(text))));
        const readOnlyCfg = loadConfig(process.env, { readOnly: true });
        const before = readStateDetail(readOnlyCfg.dataDir, sessionId);
        const beforeConn = connectionKey(readOnlyCfg);
        const role = earlyCmd?.name === "off"
          ? { role: subagentSessions.has(sessionId) ? "subagent" : "primary", isSubagent: subagentSessions.has(sessionId), parentSession: null, unresolved: false }
          : await resolveSessionRole(sessionId, input, { withParents: earlyCmd?.name === "status" });
        if (isPrivateMsg && role.role !== "primary") {
          return await finishControl("EverOS: use a primary user session to connect or change settings. No credentials were sent.");
        }
        if (role.role !== "primary" && earlyCmd?.name !== "off" && earlyCmd?.name !== "status") {
          if (earlyCmd) {
            return await finishControl("EverOS: only primary user sessions can change connection, destination, or sync settings.");
          }
          debug(`chat.message skipped (${role.role} session ${sessionId})`);
          return;
        }
        if (!text) return;
        const config = (earlyCmd?.name === "status" || earlyCmd?.name === "off" || role.role !== "primary") ? readOnlyCfg : loadConfig();
        const effectiveBeforeConn = isEquivalentLegacyMigration(readOnlyCfg, config)
          ? connectionKey(config)
          : beforeConn;
        if (earlyCmd?.name === "status" && (role.role === "unknown" || (role.role === "subagent" && role.unresolved))) {
          return await finishControl("EverOS: could not verify this session's role or parent privacy status.");
        }
        const mem = getCtx(sessionId);
        if (role.role === "primary") {
          const reply = await consumeProjectReply({ session_id: sessionId, prompt: text }, config);
          if (reply) return await finishControl(reply);
        }
        const cmd = earlyCmd;
        if (privateInput(text) && !isSetupCmd) {
          if (invitationForAssistant(text)) {
            mem.lastPrompt = "";
            mem.lastTurnId = null;
            mem.lastPromptSig = null;
            if (sessionId && sessionId !== "unknown" && sessionId !== "default") {
              recordTurnAuth(config.dataDir, sessionId, input.messageID ?? output?.message?.id ?? null, { denied: true, protect: true });
            }
            return;
          }
          return await finishControl(await consumePrivateInput({ session_id: sessionId, cwd: baseCwd, prompt: text }, config));
        }
        if (cmd) {
          if (cmd.name !== "off" && cmd.name !== "status" && role.role !== "primary") {
            return await finishControl("EverOS: only primary user sessions can change connection, destination, or sync settings.");
          }
          const res = await executeControl(cmd, input.sessionID ?? input.sessionId, text, {
            config,
            before,
            beforeConn: effectiveBeforeConn,
            primary: role.role === "primary",
            parentSession: role.parentSession,
          })
            .catch(() => ({ stop: "EverOS: check the connection status before trying again." }));
          return await finishControl(res.stop);
        }
        mem.msgSeq += 1;
        const msgNonce = input.messageID ?? output?.message?.id ?? `m${mem.msgSeq}`;
        mem.lastPrompt = text;
        mem.lastTurnId = msgNonce;
        mem.lastPromptSig = crypto.createHash("sha256").update(`${msgNonce}:${text}`).digest("hex").slice(0, 16);
        const detail = readStateDetail(config.dataDir, sessionId);
        if (captureEnabled(detail)) {
          recordSessionMessage(sessionId, {
            role: "user",
            content: text,
            id: input.messageID ?? output?.message?.id,
            turnId: mem.lastTurnId,
            ts: parseTimestampMs(output?.message?.time?.created) ?? Date.now(),
          });
        }
      } catch (error) {
        if (error instanceof EverosCommandResult) throw error;
        debug(`chat.message failed: ${error.message}`);
      }
    },

    "experimental.chat.system.transform": async (input = {}, output = {}) => {
      try {
        const sessionId = input.sessionID ?? input.sessionId ?? "default";
        if (!(await isConfirmedPrimarySession(sessionId, input))) {
          debug(`system.transform skipped (non-primary or unknown session ${sessionId})`);
          return;
        }
        const config = loadConfig();
        const mem = getCtx(sessionId);
        const locale = hostLocale(input, pluginCtx);
        if (!Array.isArray(output.system)) output.system = [];

        if (!mem.noticed) {
          mem.noticed = true;
          const notice = await sessionNotice({ session_id: sessionId, locale, cwd: baseCwd }, { config, debug, nativeOnly: true });
          if (notice?.message) output.system.push(notice.message);
          if (notice?.context) output.system.push(notice.context);
        }

        while (mem.pendingContext.length) {
          output.system.push(mem.pendingContext.shift());
        }

        if (mem.lastPrompt && mem.lastPromptSig && mem.lastRecalledSig !== mem.lastPromptSig) {
          mem.lastRecalledSig = mem.lastPromptSig;
          const recalled = await recall(
            {
              session_id: sessionId,
              cwd: baseCwd,
              locale,
              prompt: mem.lastPrompt,
              prompt_id: mem.lastTurnId,
              transcript_path: sessionId,
            },
            { config, debug },
          );
          if (recalled?.systemMessage) output.system.push(recalled.systemMessage);
          if (recalled?.additionalContext) output.system.push(recalled.additionalContext);
        }
      } catch (error) {
        debug(`system.transform failed: ${error.message}`);
      }
    },

    "tool.execute.before": async (input = {}, output = {}) => {
      const name = String(input.tool ?? input.name ?? "");
      if (!isEverosToolName(name)) return;
      const config = loadConfig(process.env, { readOnly: true });
      const sessionId = input.sessionID ?? input.sessionId ?? "default";
      const allowedInSubagent = isSubagentAllowedTool(name);
      const role = await resolveSessionRole(sessionId, input, { withParents: allowedInSubagent });
      if (role.role === "unknown") {
        throw new Error("EverOS: could not verify this session's role; memory tools are paused until the host responds.");
      }
      if (role.role === "subagent" && allowedInSubagent && role.unresolved) {
        throw new Error("EverOS: could not verify parent session privacy; memory tools are paused.");
      }
      const deny = checkToolAllowed(name, output?.args ?? input.args ?? {}, sessionId, config, {
        primary: role.role === "primary", parentSession: role.parentSession,
      });
      if (deny) throw new Error(deny);
      await guardHandoff(name, output?.args ?? input.args ?? {}, sessionId, config);
    },

    event: async ({ event } = {}) => {
      if (!event?.type) return;
      try {
        const props = event.properties ?? {};
        const sessionId = props.sessionID ?? props.sessionId ?? props.info?.sessionID ?? props.info?.sessionId ?? props.info?.id ?? "default";

        if (event.type === "session.created" || event.type === "session.updated") {
          const info = props.info ?? props;
          const hasParentKey = Boolean(info && typeof info === "object" && PARENT_KEYS.some((k) => k in info));
          const parentId = parentSessionOf(info);
          if (parentId) {
            rememberSessionKind(sessionId, true, parentId);
          } else if (
            !subagentSessions.has(sessionId)
            && info && typeof info === "object" && !Array.isArray(info)
            && !hasMalformedParentField(info)
            && hasParentKey
          ) {
            rememberSessionKind(sessionId, false);
          }
          return;
        }

        if (event.type === "message.updated" && props.info?.role === "assistant") {
          if (props.info?.summary || !(await isConfirmedPrimarySession(sessionId))) return;
          const config = loadConfig(process.env, { readOnly: true });
          const detail = readStateDetail(config.dataDir, sessionId);
          if (!captureEnabled(detail)) return;
          const rawContent = Array.isArray(props.parts) ? props.parts : (props.info?.content ?? "");
          const toolCalls = props.info?.tool_calls ?? props.info?.toolCalls;
          const text = extractText(rawContent);
          const hasToolPart = Array.isArray(rawContent)
            && rawContent.some((part) => part && typeof part === "object"
              && (part.type === "tool" || part.type === "tool_use" || part.type === "toolCall"
                || part.type === "tool-call" || part.type === "tool_call" || part.type === "function_call"));
          if (text || hasToolPart || (Array.isArray(toolCalls) && toolCalls.length > 0)) {
            recordSessionMessage(sessionId, {
              role: "assistant",
              content: Array.isArray(rawContent) ? rawContent : text,
              ...(Array.isArray(toolCalls) && toolCalls.length > 0 ? { toolCalls } : {}),
              id: props.info.id,
              ts: parseTimestampMs(props.info?.time?.created) ?? Date.now(),
            });
          }
          return;
        }

        if (event.type === "session.idle") {
          if (terminatedSessions.has(sessionId)) {
            clearTurnBuffer(sessionId);
            return;
          }
          return await trackCapture(sessionId, (async () => {
            if (terminatedSessions.has(sessionId) || !(await isConfirmedPrimarySession(sessionId))) {
              clearTurnBuffer(sessionId);
              return;
            }
            const config = loadConfig();
            const mem = getCtx(sessionId);
            await recordLive({
              config, hostSessionId: sessionId, cwd: baseCwd, debug, turnId: mem.lastTurnId, scheduleIdleTimer: true,
            }, async () => {
              if (terminatedSessions.has(sessionId) || subagentSessions.has(sessionId)) {
                clearTurnBuffer(sessionId);
                return;
              }
              if (clientApi?.session?.messages) {
                try { await loadHostHistory(sessionId); }
                catch (error) { debug(`capture history unavailable: ${error.message}`); return; }
              }
              if (terminatedSessions.has(sessionId) || subagentSessions.has(sessionId)) {
                clearTurnBuffer(sessionId);
                return;
              }
              const scan = await scanCompactions(sessionId);
              const turnId = scan.turnOrder.at(-1) ?? mem.lastTurnId;
              const tagged = turnToTaggedMessages(scan, turnId, { userId: config.subject ?? "user", agentId: AGENT_NAME });
              clearTurnBuffer(sessionId);
              if (!tagged.length || terminatedSessions.has(sessionId)) return;
              return { scan, transcriptPath: sessionId, turnId, tagged };
            });
            mem.lastPrompt = "";
          })());
        }

        if (event.type === "session.compacted") {
          if (terminatedSessions.has(sessionId)) return;
          return await trackCapture(sessionId, (async () => {
            if (terminatedSessions.has(sessionId)) return;
            const role = await resolveSessionRole(sessionId, undefined, { withParents: false });
            if (role.role !== "primary" || terminatedSessions.has(sessionId)) return;
            const config = loadConfig();
            await recordLive({ config, hostSessionId: sessionId, cwd: baseCwd, debug }, async (state) => {
              if (terminatedSessions.has(sessionId)) return;
              let cmp;
              let scan;
              let blank = Boolean(state.hadOffGap);
              if (clientApi?.session?.messages) {
                // The real event only carries sessionID. Resolve its persisted
                // summary row so event capture, sync, and restart use one ID/index.
                await loadHostHistory(sessionId);
                if (terminatedSessions.has(sessionId)) return;
                scan = await scanCompactions(sessionId);
                cmp = scan.compactions.at(-1);
                if (cmp && cmp.entryIndex >= firstCleanupStartIndex(scan)) blank = true;
                if (cmp && blank) cmp = { ...cmp, summary: "" };
              } else {
                const preScan = await scanCompactions(sessionId);
                if (firstCleanupStartIndex(preScan) < Infinity) blank = true;
                cmp = recordCompaction(sessionId, {
                  id: props.id ?? props.compactionID,
                  ts: parseTimestampMs(props.time ?? props.timestamp),
                  summary: blank ? "" : (props.summary ?? ""),
                });
                scan = await scanCompactions(sessionId);
              }
              if (!cmp || terminatedSessions.has(sessionId)) return;
              return {
                compaction: cmp, scan, transcriptPath: sessionId,
                tagged: [{ message: compactionMessage(cmp, { empty: blank }), entryIndex: cmp.entryIndex, compactionId: cmp.id }],
              };
            }).catch((error) => debug(`compaction capture failed: ${error.message}`));
            if (!terminatedSessions.has(sessionId)) {
              await finishRecording({ config, hostSessionId: sessionId, ending: false, debug });
            }
            const mem = sessionState.get(sessionId);
            if (mem) mem.lastPrompt = "";
          })());
        }

        if (event.type === "session.deleted") {
          markTerminated(sessionId);
          const existingDelete = inFlightDeletes.get(sessionId);
          if (existingDelete) {
            await existingDelete;
            return;
          }
          const runDelete = (async () => {
            while (inFlightCaptures.get(sessionId)?.size) {
              await Promise.allSettled([...inFlightCaptures.get(sessionId)]);
            }
            const role = await resolveSessionRole(sessionId, undefined, { withParents: false });
            let allowDeleteSeal = role.role === "primary";
            if (!allowDeleteSeal && role.role === "unknown" && !subagentSessions.has(sessionId)) {
              // If OpenCode already removed the session before firing session.deleted
              // (uncached primary returning 404), honor local persisted primary state
              // (wrote=true) so the engine session is still sealed cleanly.
              const roCfg = loadConfig(process.env, { readOnly: true });
              const roDetail = readStateDetail(roCfg.dataDir, sessionId);
              if (roDetail.ok && !roDetail.missing && roDetail.state.wrote) {
                allowDeleteSeal = true;
              }
            }
            if (!allowDeleteSeal) {
              clearSessionBuffer(sessionId);
              sessionState.delete(sessionId);
              subagentSessions.delete(sessionId);
              primarySessions.delete(sessionId);
              return;
            }
            const config = loadConfig();
            await finishRecording({ config, hostSessionId: sessionId, ending: true, debug });
            clearSessionBuffer(sessionId);
            sessionState.delete(sessionId);
            subagentSessions.delete(sessionId);
            primarySessions.delete(sessionId);
            pruneState(config.dataDir);
          })();
          inFlightDeletes.set(sessionId, runDelete);
          try {
            await runDelete;
          } finally {
            if (inFlightDeletes.get(sessionId) === runDelete) inFlightDeletes.delete(sessionId);
          }
        }
      } catch (error) {
        debug(`event handler failed: ${error.message}`);
      }
    },
  };
};

export default EverosPlugin;
