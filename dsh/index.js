import { captureEnabled } from "./hooks/scripts/lib/session-policy.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isConnected, loadConfig } from "./hooks/scripts/lib/config.js";
import { parseCommand, runCommand } from "./hooks/scripts/lib/commands.js";
import { literalInput } from "./hooks/scripts/lib/command-input.js";
import { invitationForAssistant, privateInput } from "./hooks/scripts/lib/private-input.js";
import {
  compactionMessage,
  firstCleanupStartIndex,
} from "./hooks/scripts/lib/generic-transcript.js";
import { extractText, parseTimestampMs, stripInjectedEverosContext } from "./hooks/scripts/lib/generic-turn.js";
import { handoffSessionActive, handoffPrompt, handoffSelection, parseHandoffPrompt, parseHandoffRequest, sessionNotice, verifiedHandoff } from "./hooks/scripts/lib/notice.js";
import { recall } from "./hooks/scripts/lib/recall.js";
import { finishRecording, recordLive } from "./hooks/scripts/lib/recording.js";
import { connectionKey, engineSessionIdFor, mutateState, pruneState, readStateDetail, recordTurnAuth } from "./hooks/scripts/lib/state.js";
import { checkToolAllowed, isEverosToolName, isSubagentAllowedTool } from "./hooks/scripts/lib/tool-guard-core.js";
import { hostLocale } from "./hooks/scripts/lib/host-input.js";
import { executeNativeTool, nativeTools } from "./hooks/scripts/lib/native-tools.js";
import {
  clearSessionEvents,
  clearTurnBuffer,
  takeSessionTurn,
  pushSessionEventMessage,
  recordCompaction,
  scanCompactions,
  setSessionHistoryReader,
  turnToTaggedMessages,
} from "./hooks/scripts/lib/transcript.js";
import {
  AGENT_NAME,
  COMMAND_DEADLINE_MS,
} from "./hooks/scripts/lib/constants.js";

export const name = "everos";
export const inject = ["tools", "commands", "sessionQuery"];

const TEXT_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    text: { type: "string" },
  },
  required: ["ok", "text"],
};

const BUNDLED_SKILLS = ["everos-manage", "handoff", "project-memory", "import-history"];
const SKILLS_ROOT = fileURLToPath(new URL("./skills/", import.meta.url));

function stripYamlQuotes(value) {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseSkillMarkdown(raw, fallbackName) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { name: fallbackName, description: "", content: raw.trim() };
  const [, frontmatter, body] = match;
  let skillName = fallbackName;
  let description = "";
  const lines = frontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2];
    if ((val === ">" || val === "|" || val === ">-" || val === "|-") && i + 1 < lines.length) {
      const parts = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === "")) {
        parts.push(lines[i + 1].trim());
        i += 1;
      }
      val = parts.join(val.startsWith(">") ? " " : "\n").trim();
    } else {
      val = stripYamlQuotes(val);
    }
    if (key === "name" && val) skillName = val;
    else if (key === "description") description = val;
  }
  return { name: skillName, description, content: body.trim() };
}

export function loadBundledSkills() {
  const loaded = [];
  for (const dirName of BUNDLED_SKILLS) {
    const skillDir = path.join(SKILLS_ROOT, dirName);
    const skillFile = path.join(skillDir, "SKILL.md");
    if (!fs.existsSync(skillFile)) continue;
    const { name: skillName, description, content } = parseSkillMarkdown(
      fs.readFileSync(skillFile, "utf8"),
      dirName,
    );
    if (!skillName || !description) continue;
    loaded.push({
      name: skillName,
      description,
      content,
      source: "bundled",
      provider: "everos",
      path: skillFile,
      resourceBase: { kind: "directory", path: skillDir },
    });
  }
  return loaded;
}

function nonEmptySessionId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed !== "unknown" && trimmed !== "default" ? trimmed : null;
}

function parentFromHeader(header) {
  if (!header || typeof header !== "object") return null;
  return nonEmptySessionId(header.parentSession) ?? nonEmptySessionId(header.parent_session_id);
}

function isSubagentHeader(header) {
  if (!header || typeof header !== "object") return false;
  return header.origin === "subagent"
    || Boolean(parentFromHeader(header))
    || (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0);
}

function hasExplicitRoleHeader(header) {
  if (!header || typeof header !== "object") return false;
  return "origin" in header || "parentSession" in header || "parent_session_id" in header || "delegationDepth" in header;
}

function parentSessionFromMeta(obj) {
  if (!obj || typeof obj !== "object") return null;
  return (
    parentFromHeader(obj)
    ?? parentFromHeader(obj.header)
    ?? parentFromHeader(obj.meta)
    ?? parentFromHeader(obj.session)
    ?? parentFromHeader(obj.session?.header)
    ?? parentFromHeader(obj.session?.meta)
  );
}

function isSubagentMeta(obj) {
  if (!obj || typeof obj !== "object") return false;
  return obj.primary === false || obj.isSubagent === true || obj.is_subagent === true
    || isSubagentHeader(obj)
    || isSubagentHeader(obj.header)
    || isSubagentHeader(obj.meta)
    || isSubagentHeader(obj.session)
    || isSubagentHeader(obj.session?.header)
    || isSubagentHeader(obj.session?.meta);
}

function agentSessionId(agent) {
  return String(agent?.sessionId ?? agent?.session?.id ?? agent?.id ?? "dsh-session");
}

function agentCwd(agent, fallback = null) {
  return (
    agent?.cwd
    ?? agent?.session?.header?.cwd
    ?? agent?.session?.meta?.cwd
    ?? fallback
    ?? process.cwd()
  );
}

function isUserMessage(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.role === undefined || msg.role === null) return true;
  return String(msg.role).toLowerCase() === "user";
}

function injectContextIntoMessages(messages, contextText) {
  if (!contextText || !Array.isArray(messages) || !messages.length) return messages;
  const idx = messages.findIndex(isUserMessage);
  if (idx === -1) return messages;
  const target = messages[idx];
  const block = { type: "text", text: contextText };
  let updated;
  if (typeof target.content === "string") {
    updated = { ...target, content: `${contextText}\n\n${target.content}` };
  } else if (Array.isArray(target.content)) {
    updated = { ...target, content: [block, ...target.content] };
  } else {
    updated = { ...target, content: [block] };
  }
  return [...messages.slice(0, idx), updated, ...messages.slice(idx + 1)];
}

/**
 * EverOS 2.0 native DeepSeek Harness (DSH / Cordis) plugin.
 *
 * Uses verified DSH 0.2.2+ Cordis contracts:
 * - `agent/created`: tracks session cwd & triggers one-time notice flag
 * - `ctx.commands.register`: exposes human controls without a model turn
 * - `ctx.sessionQuery.readSession`: reads complete durable history for sync and privacy floors
 * - `agent/pre-step` (waterfall): intercepts legacy control text & injects recalled context
 * - `tools/pre-execute` (waterfall): enforces `/everos:personal`, scope isolation, and fail-closed guard
 * - `session/event`: buffers `user/message`, `assistant/message`, `tool/result`, compaction events,
 *   and writes turns on `turn/end`
 * - `session/flush` & `agent/disposed`: awaits pending writes; seals session & ends live activity on dispose
 * - `ctx.tools.register`: registers the full consolidated EverOS native toolset (memory, governance, collab, and workspace tools)
 */
export function apply(ctx) {
  const MAX_ANCESTOR_DEPTH = 8;
  const ROLE_QUERY_TIMEOUT_MS = 2000;
  const UNRESOLVED_PARENT = Symbol("unresolved");
  const noticed = new Set();
  const sessionCwds = new Map();
  const activeTurnBySession = new Map();
  const pendingWrites = new Map(); // sessionId -> Set<Promise>
  const subagentSessions = new Map(); // sessionId -> parentSessionId | null | UNRESOLVED_PARENT
  const primarySessions = new Set();
  const inFlightRoleQueries = new Map();
  const preStepBaselineStore = new AsyncLocalStorage();
  let stepSeq = 0;

  const sameStateBaseline = (a, b) => (
    a.ok === b.ok
    && (!a.ok || (a.state?.privacyGen ?? 0) === (b.state?.privacyGen ?? 0))
  );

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

  const markSubagent = (sessionId, parentId = UNRESOLVED_PARENT) => {
    const existing = subagentSessions.has(sessionId) ? subagentSessions.get(sessionId) : UNRESOLVED_PARENT;
    let nextParent = existing;
    if (typeof parentId === "string" && parentId) {
      nextParent = parentId;
    } else if (parentId === null && existing === UNRESOLVED_PARENT) {
      nextParent = null;
    }
    subagentSessions.set(sessionId, nextParent);
    primarySessions.delete(sessionId);
  };

  async function readSessionWithTimeout(sessionId, timeoutMs = ROLE_QUERY_TIMEOUT_MS) {
    if (timeoutMs <= 0) throw new Error("DSH session query timed out");
    let work;
    try {
      work = Promise.resolve(ctx.sessionQuery.readSession(sessionId));
    } catch (error) {
      work = Promise.reject(error);
    }
    let timer;
    try {
      return await Promise.race([
        work,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("DSH session query timed out")), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function queryDirectRole(sessionId, deadlineAt = Date.now() + ROLE_QUERY_TIMEOUT_MS) {
    if (!sessionId || sessionId === "default") return { role: "primary", parentId: null, unresolved: false };
    if (subagentSessions.has(sessionId)) {
      const cachedParent = subagentSessions.get(sessionId);
      if (cachedParent !== UNRESOLVED_PARENT || typeof ctx.sessionQuery?.readSession !== "function") {
        return { role: "subagent", parentId: typeof cachedParent === "string" ? cachedParent : null, unresolved: false };
      }
    } else if (primarySessions.has(sessionId)) {
      return { role: "primary", parentId: null, unresolved: false };
    } else if (typeof ctx.sessionQuery?.readSession !== "function") {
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
      let timer;
      try {
        return await Promise.race([
          inFlightRoleQueries.get(sessionId),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("DSH session query timed out")), remainingMs);
            timer.unref?.();
          }),
        ]);
      } catch {
        if (subagentSessions.has(sessionId)) {
          const p = subagentSessions.get(sessionId);
          return { role: "subagent", parentId: typeof p === "string" ? p : null, unresolved: p === UNRESOLVED_PARENT };
        }
        return { role: "unknown", parentId: null, unresolved: true };
      } finally {
        clearTimeout(timer);
      }
    }
    let query;
    query = Promise.resolve()
      .then(async () => {
        const snapshot = await readSessionWithTimeout(sessionId, Math.min(ROLE_QUERY_TIMEOUT_MS, Math.max(1, deadlineAt - Date.now())));
        if (!snapshot?.session || snapshot.session.id !== sessionId) {
          if (subagentSessions.has(sessionId)) {
            const p = subagentSessions.get(sessionId);
            return { role: "subagent", parentId: typeof p === "string" ? p : null, unresolved: p === UNRESOLVED_PARENT };
          }
          return { role: "unknown", parentId: null, unresolved: true };
        }
        if (isSubagentMeta(snapshot.session)) {
          const parentId = parentSessionFromMeta(snapshot.session);
          markSubagent(sessionId, parentId ?? null);
          return { role: "subagent", parentId: parentId ?? null, unresolved: false };
        }
        if (subagentSessions.has(sessionId)) {
          markSubagent(sessionId, null);
          const p = subagentSessions.get(sessionId);
          return { role: "subagent", parentId: typeof p === "string" ? p : null, unresolved: false };
        }
        if (
          hasExplicitRoleHeader(snapshot.session)
          || hasExplicitRoleHeader(snapshot.session.header)
          || hasExplicitRoleHeader(snapshot.session.meta)
        ) {
          primarySessions.add(sessionId);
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

  async function resolveSessionRole(sessionId, obj, { withParents = false } = {}) {
    const deadlineAt = Date.now() + ROLE_QUERY_TIMEOUT_MS;
    if (isSubagentMeta(obj)) {
      const parentId = parentSessionFromMeta(obj);
      markSubagent(sessionId, parentId ?? UNRESOLVED_PARENT);
      if (!withParents) return { role: "subagent", isSubagent: true, parentSession: null, unresolved: false };
      let firstParent = parentId;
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

  async function isConfirmedPrimarySession(sessionId, obj) {
    return (await resolveSessionRole(sessionId, obj, { withParents: false })).role === "primary";
  }

  const trackWrite = (sessionId, promise) => {
    let set = pendingWrites.get(sessionId);
    if (!set) {
      set = new Set();
      pendingWrites.set(sessionId, set);
    }
    set.add(promise);
    promise
      .finally(() => {
        set.delete(promise);
        if (set.size === 0) pendingWrites.delete(sessionId);
      })
      .catch(() => {});
  };

  const debug = (msg) => {
    if (loadConfig(process.env, { readOnly: true }).debug) process.stderr.write(`[everos:dsh] ${msg}\n`);
  };

  const bindHistory = (agent) => {
    const sessionId = agentSessionId(agent);
    if (ctx.sessionQuery?.readSession) {
      setSessionHistoryReader(sessionId, async () => {
        const snapshot = await readSessionWithTimeout(sessionId, COMMAND_DEADLINE_MS);
        if (snapshot?.session?.id !== sessionId) throw new Error("DSH returned history for another session");
        if (isSubagentMeta(snapshot.session)) {
          markSubagent(sessionId, parentSessionFromMeta(snapshot.session) ?? null);
          throw new Error("only primary user sessions can sync or enable history");
        }
        return snapshot;
      });
    }
    return sessionId;
  };

  // The Web profile has both services. A minimal profile can still render
  // the verified first message through the ordinary human command ledger.
  let web = typeof ctx.inject === "function" ? null : ctx;
  const handoffTurns = new Map();
  const launchHandoff = async ({ agent, rawInput = "", signal = new AbortController().signal }) => {
    const session = agentSessionId(agent);
    const cwd = agent?.cwd ?? agent?.session?.header?.cwd ?? agent?.session?.meta?.cwd;
    const input = { session_id: session, cwd };
    const invalid = { kind: "error", text: "EverOS · 未确认项目或待接手任务。请核对账号、项目和交接提醒后使用 /everos-handoff-new task:任务ID。原会话未领取。" };
    const request = parseHandoffRequest("新会话接手" + rawInput);
    if (!request || !nonEmptySessionId(session) || session === "dsh-session" || !path.isAbsolute(cwd ?? "")) return invalid;
    handoffTurns.set(session, { source: true });
    let manual;
    try {
      signal.throwIfAborted();
      const config = loadConfig(process.env, { readOnly: true });
      const before = readStateDetail(config.dataDir, session).state.handoffReceipt;
      if (!before || !(await isConfirmedPrimarySession(session, agent))) return invalid;
      const target = await verifiedHandoff(input, config, before, request.id);
      if (!target) return invalid;
      const text = handoffPrompt(target);
      manual = { kind: "error", text: "EverOS · 请先检查工作区侧栏。若没有收到首句，请在同一工作区的空白新对话发送以下内容。原会话未领取。\n" + text };
      const host = web;
      const controller = host?.sessionController;
      const registry = host?.workspaceRegistry;
      if (!controller?.create || !controller.prompt || !registry?.list) return manual;
      const owners = registry.list().filter(w => w.sessionIds.includes(session));
      if (owners.length !== 1 || !owners[0].id || owners[0].path !== cwd || registry.archivedSessionIds.includes(session)) return manual;
      const workspaceId = owners[0].id;
      const existing = new Set(owners[0].sessionIds);
      signal.throwIfAborted();
      const at = Date.now();
      const reserved = mutateState(config.dataDir, session, state => {
        const receipt = state.handoffReceipt;
        if (!handoffSessionActive(state, config, target.project) ||
            handoffSelection(before, receipt, request.id) !== target.task ||
            (receipt.launch?.task === target.task && at - receipt.launch.at < 90000)) return null;
        return { ...state, handoffReceipt: { ...receipt, launch: { task: target.task, at } } };
      });
      if (!reserved.written) return { kind: "error", text: "EverOS · 接手请求正在处理或项目已变化。请先检查工作区侧栏，未重复新建。" };
      if (config.isCurrent?.() === false) return invalid;
      // Never supply an existing sessionId. DSH would resume that session.
      const { sessionId } = await controller.create({ workspaceId });
      signal.throwIfAborted();
      if (!nonEmptySessionId(sessionId) || existing.has(sessionId)) return manual;
      if (!(await verifiedHandoff(input, config, before, request.id))) return invalid;
      const snapshot = await readSessionWithTimeout(sessionId);
      if (snapshot.session?.id !== sessionId || snapshot.session.cwd !== cwd || isSubagentMeta(snapshot.session) ||
          snapshot.session.isSeeded || snapshot.events.some(e => /^(user|assistant)\/message$|^turn\/start$/.test(e.type))) return manual;
      signal.throwIfAborted();
      const current = readStateDetail(config.dataDir, session).state;
      if (config.isCurrent?.() === false || !handoffSessionActive(current, config, target.project) ||
          current.handoffReceipt?.launch?.at !== at || current.handoffReceipt.launch.task !== target.task) return invalid;
      if (web !== host || !registry.list().some(w => w.id === workspaceId && w.path === cwd &&
          w.sessionIds.includes(session) && w.sessionIds.includes(sessionId)) ||
          registry.archivedSessionIds.some(id => id === session || id === sessionId)) return manual;
      const receipt = await controller.prompt({
        sessionId, requestId: randomUUID(), mode: "queue", content: [{ type: "text", text }],
      }, signal);
      if (receipt?.accepted !== true) return manual;
      return { kind: "success", text: `EverOS · 已向同工作区的新对话 ${sessionId} 提交核对请求。请在侧栏查看接手结果，原会话未领取。` };
    } catch {
      return signal.aborted ? invalid : (manual ?? invalid);
    }
  };

  const controls = {
    off: "Stop EverOS automatic recall and saving for this session",
    on: "Resume EverOS for new messages in this session",
    personal: "Keep this session in personal memory only",
    profile: "List, select, add or remove saved EverOS connections",
    confirm: "Confirm a changed identity",
    web: "Open EverOS or confirm a browser sign-in with six digits",
    status: "Show this session's EverOS upload state and destination",
    sync: "Explicitly upload this session's complete local history",
  };
  if (ctx.commands?.register) {
    ctx.inject?.(["sessionController", "workspaceRegistry"], scope => {
      web = scope;
      scope.effect(() => () => { if (web === scope) web = null; });
    });
    ctx.commands.register({
      name: "everos-handoff-new",
      description: "Open a new conversation in this workspace for a pending handoff",
      input: { hint: "[task:ID]" },
      handler: launchHandoff,
    });
    for (const [name, description] of Object.entries(controls)) {
      ctx.commands.register({
        name: `everos-${name}`,
        description,
        ...(name === "profile" ? { input: { hint: "list, here, default, remove or cancel" } } : {}),
        ...(name === "confirm" ? { input: { hint: "confirmation code" } } : {}),
        ...(name === "sync" ? { input: { hint: "[project name or id | --personal]" } } : {}),
        async handler({ agent, rawInput = "", signal }) {
          try {
            signal?.throwIfAborted();
            if (!["sync", "web", "confirm", "profile"].includes(name) && rawInput.trim()) return { kind: "error", text: `EverOS: ${name} does not accept arguments.` };
            const command = parseCommand(`/everos:${name}${rawInput}`);
            if (!command || command.error) return { kind: "error", text: command?.error ?? "EverOS: invalid command." };
            const sessionId = bindHistory(agent);
            const readOnlyCfg = loadConfig(process.env, { readOnly: true });
            const inheritedBaseline = preStepBaselineStore.getStore();
            const useInherited = Boolean(
              inheritedBaseline && inheritedBaseline.sessionId === sessionId && inheritedBaseline.name === name,
            );
            const before = useInherited ? inheritedBaseline.before : readStateDetail(readOnlyCfg.dataDir, sessionId);
            const beforeConn = useInherited ? inheritedBaseline.beforeConn : connectionKey(readOnlyCfg);
            // Never block /everos-off on an async sessionQuery lookup.
            const role = name === "off"
              ? { role: subagentSessions.has(sessionId) ? "subagent" : "primary", isSubagent: subagentSessions.has(sessionId), parentSession: null, unresolved: false }
              : await resolveSessionRole(sessionId, agent, { withParents: name === "status" });
            if (name !== "off" && name !== "status" && role.role !== "primary") {
              return { kind: "error", text: "EverOS: only primary user sessions can change connection, destination, or sync settings." };
            }
            if (name === "status" && (role.role === "unknown" || (role.role === "subagent" && role.unresolved))) {
              return { kind: "error", text: "EverOS: could not verify this session's role or parent privacy status." };
            }
            const config = (name === "status" || name === "off" || role.role !== "primary") ? readOnlyCfg : loadConfig();
            const baselineCfg = useInherited ? inheritedBaseline.beforeCfg : readOnlyCfg;
            const effectiveBeforeConn = isEquivalentLegacyMigration(baselineCfg, config)
              ? connectionKey(config)
              : beforeConn;
            if (name === "sync" || name === "on") {
              if (!ctx.sessionQuery?.readSession) throw new Error("DSH session history service is unavailable; settings were not changed");
              if (name === "sync" && !before.ok) throw new Error("session state is unreadable; settings were not changed");
              const mid = readStateDetail(config.dataDir, sessionId);
              if (!sameStateBaseline(before, mid)
                  || connectionKey(loadConfig(process.env, { readOnly: true })) !== effectiveBeforeConn) {
                throw new Error("session privacy settings changed while reading history; retry the command");
              }
              await scanCompactions(sessionId);
              signal?.throwIfAborted();
              const current = readStateDetail(config.dataDir, sessionId);
              if (!sameStateBaseline(before, current)
                  || connectionKey(loadConfig(process.env, { readOnly: true })) !== effectiveBeforeConn) {
                throw new Error("session privacy settings changed while reading history; retry the command");
              }
            } else if (name === "personal" && before.ok) {
              const current = readStateDetail(config.dataDir, sessionId);
              if (!sameStateBaseline(before, current)
                  || connectionKey(loadConfig(process.env, { readOnly: true })) !== effectiveBeforeConn) {
                throw new Error("session privacy settings changed while starting; retry the command");
              }
            }
            const result = await runCommand(command, {
              session_id: sessionId, cwd: agentCwd(agent), transcript_path: sessionId,
            }, { config, debug, primary: role.role === "primary", parentSession: role.parentSession });
            return { kind: "success", text: result.stop };
          } catch (error) {
            return { kind: "error", text: `EverOS: ${error.message}.` };
          }
        },
      });
    }
  }

  const registerBundledSkills = (skillsService) => {
    if (typeof skillsService?.register !== "function") return;
    for (const skill of loadBundledSkills()) {
      skillsService.register(skill);
    }
  };
  if (typeof ctx?.inject === "function") {
    ctx.inject(["skills"], (skillsCtx) => {
      registerBundledSkills(skillsCtx?.skills);
    });
  } else if (typeof ctx?.skills?.register === "function") {
    registerBundledSkills(ctx.skills);
  }

  if (ctx?.tools?.register) {
    for (const def of nativeTools(hostLocale(ctx))) {
      ctx.tools.register({
        name: def.name,
        description: def.description,
        parameters: def.parameters,
        output: {
          schema: TEXT_OUTPUT_SCHEMA,
          render(_args, value) {
            return [{ type: "text", text: String(value?.text ?? "") }];
          },
        },
        async execute(args, exec) {
          const agent = exec?.agent;
          const sid = agentSessionId(agent);
          const allowedInSubagent = isSubagentAllowedTool(def.name);
          const role = await resolveSessionRole(sid, agent, { withParents: allowedInSubagent });
          if (role.role === "unknown") {
            return { ok: false, text: "EverOS: could not verify this session's role; memory tools are paused until the host responds." };
          }
          if (role.role === "subagent" && allowedInSubagent && role.unresolved) {
            return { ok: false, text: "EverOS: could not verify parent session privacy; memory tools are paused." };
          }
          const handoff = handoffTurns.get(sid);
          let claimConfig;
          if (handoff && /^everos_task(?:_|$)/.test(def.name)) {
            if (handoff.source) return { ok: false, text: "EverOS · 原会话不能领取或修改任务。" };
            const deny = { ok: false, text: "EverOS · 只有新会话核对本人待接手且无人持有的指定任务后才能领取。" };
            const config = loadConfig(process.env, { readOnly: true });
            const before = readStateDetail(config.dataDir, sid).state.handoffReceipt;
            if (role.role !== "primary" || def.name !== "everos_task" || args?.action !== "update" ||
                args.id !== handoff.task || args.status !== "in_progress" || args.force || args.owner != null ||
                args.project_id !== handoff.project || before?.project !== handoff.project ||
                before.launch?.task === handoff.task || args.session !== engineSessionIdFor(config.dataDir, sid)) return deny;
            const verified = await verifiedHandoff({ session_id: sid, cwd: agentCwd(agent) }, config, before, handoff.task).catch(() => null);
            if (!verified || handoffTurns.get(sid) !== handoff) return deny;
            claimConfig = config;
          }
          const res = await executeNativeTool(def.name, args ?? {}, {
            config: claimConfig,
            cwd: agentCwd(agent),
            hostSessionId: sid,
            signal: exec?.signal,
            primary: role.role === "primary",
            parentSession: role.parentSession,
          });
          return { ok: res.ok, text: res.text };
        },
      });
    }
  }

  ctx.on("agent/created", ({ agent } = {}) => {
    if (!agent) return;
    const sid = agentSessionId(agent);
    if (isSubagentMeta(agent)) {
      markSubagent(sid, parentSessionFromMeta(agent) ?? UNRESOLVED_PARENT);
      debug(`agent/created: ignoring subagent session ${sid}`);
      return;
    }
    bindHistory(agent);
    const explicit = agent?.cwd ?? agent?.session?.header?.cwd ?? agent?.session?.meta?.cwd;
    if (explicit || !sessionCwds.has(sid)) {
      sessionCwds.set(sid, explicit ?? process.cwd());
    }
  });

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind !== "enter") return decision;
    try {
      const sessionId = agentSessionId(payload?.agent);
      const msgs = Array.isArray(decision.messages) ? decision.messages : [];
      const userMsgs = msgs.filter(isUserMessage);
      const prompt = userMsgs.map((m) => extractText(m?.content)).filter(Boolean).join("\n").trim();

      // Only original user input can launch a new conversation. The waterfall
      // may include reminders from other plugins as additional user messages.
      const originals = (payload.messages ?? msgs).filter(m => isUserMessage(m) &&
        ["human", "user"].includes(m.source?.kind) && !m.source.principal);
      const original = originals.length === 1 ? originals[0].content : null;
      const direct = typeof original === "string" ? original
        : original?.length === 1 && original[0].type === "text" ? original[0].text : "";
      const request = parseHandoffRequest(direct);
      if (request || parseHandoffRequest(prompt)) {
        if (request && ctx.commands?.execute) {
          const line = "/everos-handoff-new" + (request.id ? " task:" + request.id : "");
          try {
            await ctx.commands.execute(payload.agent, line, [], payload.signal ?? new AbortController().signal);
          } catch { /* A failed command must never become a model turn in the source. */ }
        }
        return { kind: "reject" };
      }
      if (originals.length) {
        const target = parseHandoffPrompt(direct);
        if (target) handoffTurns.set(sessionId, target);
        else handoffTurns.delete(sessionId);
      }

      // Parse control/private input and snapshot privacy generation BEFORE any
      // async sessionQuery lookup so an older text /on can never overwrite a
      // newer /off and credentials never leak to the model in subagents.
      const command = parseCommand(prompt);
      const isSetupCmd = ["profile", "confirm", "web"].includes(command?.name);
      const privateMessage = privateInput(prompt);
      const readOnlyCfg = loadConfig(process.env, { readOnly: true });
      const entryBefore = readStateDetail(readOnlyCfg.dataDir, sessionId);
      const entryConn = connectionKey(readOnlyCfg);

      if (!isSetupCmd && privateMessage && invitationForAssistant(prompt)) {
        if (!isSubagentMeta(payload?.agent) && !subagentSessions.has(sessionId)) {
          activeTurnBySession.delete(sessionId);
          if (nonEmptySessionId(sessionId)) {
            recordTurnAuth(readOnlyCfg.dataDir, sessionId, userMsgs.at(-1)?.id ?? null, { denied: true, protect: true });
          }
        }
        return decision;
      } else if (isSetupCmd || privateMessage) {
        if (isSubagentMeta(payload?.agent) || subagentSessions.has(sessionId)) {
          return { kind: "reject" };
        }
        if (!ctx.commands?.execute || userMsgs.length !== 1 || userMsgs[0].source?.kind !== "human") {
          return { kind: "reject" };
        }
        if (privateMessage && !command) {
          // Pre-step is too late to submit an invitation as a new command:
          // doing so would copy the raw credential into the command ledger.
          return { kind: "reject" };
        }
      }

      const role = command?.name === "off"
        ? { role: (isSubagentMeta(payload?.agent) || subagentSessions.has(sessionId)) ? "subagent" : "primary", isSubagent: isSubagentMeta(payload?.agent) || subagentSessions.has(sessionId), parentSession: null, unresolved: false }
        : await resolveSessionRole(sessionId, payload?.agent, { withParents: command?.name === "status" });

      if ((isSetupCmd || (privateMessage && !invitationForAssistant(prompt))) && role.role !== "primary") {
        return { kind: "reject" };
      }

      if (command && ctx.commands?.execute) {
        if (command.name !== "off" && command.name !== "status" && role.role !== "primary") {
          return { kind: "reject" };
        }
        let baseline = null;
        if (["sync", "on", "personal", "resume"].includes(command.name)) {
          const mid = readStateDetail(readOnlyCfg.dataDir, sessionId);
          if ((command.name === "sync" && !entryBefore.ok)
              || !sameStateBaseline(entryBefore, mid)
              || connectionKey(loadConfig(process.env, { readOnly: true })) !== entryConn) {
            return { kind: "reject" };
          }
          baseline = { sessionId, name: command.name, before: entryBefore, beforeConn: entryConn, beforeCfg: readOnlyCfg };
        }
        // Preserve the exact suffix, including invalid sync options, for registry validation.
        const line = command.name === "web" ? (command.error ? "/everos-web invalid" : ("/everos-web " + (command.code ?? "")).trim()) : literalInput(prompt).replace(/^(?:[/$]everos:|\/?everos\s+)(off|on|personal|status|sync|confirm|profile)/i, "/everos-$1");
        try {
          await preStepBaselineStore.run(baseline, () =>
            ctx.commands.execute(payload.agent, line, [], payload.signal ?? new AbortController().signal),
          );
        } catch {
          return { kind: "reject" };
        }
        return { kind: "reject" };
      }

      if (role.role !== "primary" && command?.name !== "off" && command?.name !== "status") {
        debug(`agent/pre-step skipped (${role.role} session ${sessionId})`);
        return decision;
      }

      const config = (command?.name === "status" || command?.name === "off" || role.role !== "primary") ? readOnlyCfg : loadConfig();
      const effectiveEntryConn = isEquivalentLegacyMigration(readOnlyCfg, config)
        ? connectionKey(config)
        : entryConn;
      if (role.role === "primary") bindHistory(payload?.agent);
      const cwd = agentCwd(payload?.agent, sessionCwds.get(sessionId));
      if (role.role === "primary") sessionCwds.set(sessionId, cwd);
      const chunks = [];

      const locale = hostLocale(payload, payload?.agent, ctx);
      const skipInitialNotice = command?.name === "off" || command?.name === "status";
      if (role.role === "primary" && !skipInitialNotice && !noticed.has(sessionId)) {
        noticed.add(sessionId);
        const notice = await sessionNotice({ session_id: sessionId, locale, cwd }, { config, debug, nativeOnly: true });
        if (notice?.message) chunks.push(notice.message);
        if (notice?.context) chunks.push(notice.context);
      }

      if (prompt) {
        const cmd = command;
        if (cmd) {
          if (cmd.name !== "off" && cmd.name !== "status" && role.role !== "primary") {
            chunks.push("[EverOS command result — tell the user verbatim]\nEverOS: only primary user sessions can change connection, destination, or sync settings.");
          } else if (cmd.name === "status" && (role.role === "unknown" || (role.role === "subagent" && role.unresolved))) {
            chunks.push("[EverOS command result — tell the user verbatim]\nEverOS: could not verify this session's role or parent privacy status.");
          } else {
            if (["sync", "on", "personal", "resume"].includes(cmd.name)) {
              const mid = readStateDetail(config.dataDir, sessionId);
              if ((cmd.name === "sync" && !entryBefore.ok)
                  || !sameStateBaseline(entryBefore, mid)
                  || connectionKey(loadConfig(process.env, { readOnly: true })) !== effectiveEntryConn) {
                chunks.push("[EverOS command result — tell the user verbatim]\nEverOS: session privacy settings changed while starting; retry the command.");
                const wrapped = `<everos_context>\n${chunks.join("\n\n")}\n</everos_context>`;
                return { ...decision, messages: injectContextIntoMessages(msgs, wrapped) };
              }
            }
            const res = await runCommand(
              cmd,
              { session_id: sessionId, cwd, prompt, transcript_path: sessionId },
              { config, debug, primary: role.role === "primary", parentSession: role.parentSession },
            );
            if (res?.stop) chunks.push(`[EverOS command result — tell the user verbatim]\n${res.stop}`);
            if (res?.additionalContext) chunks.push(res.additionalContext);
          }
        } else {
          stepSeq += 1;
          const turnId = userMsgs.at(-1)?.id ?? `dsh_${Date.now()}_${stepSeq}`;
          activeTurnBySession.set(sessionId, turnId);
          const recalled = await recall(
            { session_id: sessionId, locale, cwd, prompt, prompt_id: turnId, transcript_path: sessionId },
            { config, debug },
          );
          if (recalled?.systemMessage) chunks.push(recalled.systemMessage);
          if (recalled?.additionalContext) chunks.push(recalled.additionalContext);
        }
      }

      if (!chunks.length) return decision;
      const wrapped = `<everos_context>\n${chunks.join("\n\n")}\n</everos_context>`;
      return { ...decision, messages: injectContextIntoMessages(msgs, wrapped) };
    } catch (error) {
      debug(`agent/pre-step failed: ${error.message}`);
      return decision;
    }
  });

  ctx.on("tools/pre-execute", async (exec, next) => {
    const toolName = String(exec?.name ?? "");
    if (isEverosToolName(toolName)) {
      const config = loadConfig(process.env, { readOnly: true });
      const sid = agentSessionId(exec?.agent);
      const allowedInSubagent = isSubagentAllowedTool(toolName);
      const role = await resolveSessionRole(sid, exec?.agent, { withParents: allowedInSubagent });
      if (role.role === "unknown") {
        return { kind: "deny", reason: "EverOS: could not verify this session's role; memory tools are paused until the host responds." };
      }
      if (role.role === "subagent" && allowedInSubagent && role.unresolved) {
        return { kind: "deny", reason: "EverOS: could not verify parent session privacy; memory tools are paused." };
      }
      const deny = checkToolAllowed(toolName, exec?.args ?? exec?.arguments ?? {}, sid, config, {
        primary: role.role === "primary", parentSession: role.parentSession,
      });
      if (deny) return { kind: "deny", reason: deny };
    }
    return next();
  });

  ctx.on("session/event", (session, event) => {
    if (!session || !event?.type) return;
    const sessionId = String(session.id ?? "dsh-session");
    if (isSubagentMeta(session) || subagentSessions.has(sessionId)) {
      markSubagent(sessionId, parentSessionFromMeta(session) ?? UNRESOLVED_PARENT);
      return;
    }
    if (session.meta?.cwd) sessionCwds.set(sessionId, session.meta.cwd);
    const data = event.data && typeof event.data === "object" ? event.data : {};
    const eventTs = event.time ?? event.ts ?? Date.now();
    const seqId = event.seq !== undefined ? `seq_${event.seq}` : undefined;

    if (event.type === "compaction/summary" || event.type === "session/compacted" || event.type === "context/compacted" || event.type === "compaction") {
      const cwd = sessionCwds.get(sessionId) ?? process.cwd();
      const write = isConfirmedPrimarySession(sessionId, session)
        .then((isPrimary) => {
          if (!isPrimary) {
            clearSessionEvents(sessionId);
            return 0;
          }
          const config = loadConfig();
          return recordLive({ config, hostSessionId: sessionId, cwd, debug }, async (state) => {
            const cmp = recordCompaction(sessionId, {
              id: data.compactionId ?? data.id ?? event.id ?? seqId,
              entryIndex: event.seq,
              ts: parseTimestampMs(eventTs),
              summary: state.hadOffGap ? "" : (data.summary ?? data.content ?? ""),
            });
            if (!cmp) return;
            const scan = await scanCompactions(sessionId);
            const cleanup = firstCleanupStartIndex(scan);
            const blank = Boolean(state.hadOffGap) || (Number.isInteger(event.seq) ? cmp.entryIndex >= cleanup : cleanup < Infinity);
            return {
              compaction: cmp, scan, transcriptPath: sessionId,
              tagged: [{ message: compactionMessage(cmp, { empty: blank }), entryIndex: cmp.entryIndex, compactionId: cmp.id }],
            };
          });
        })
        .catch((error) => debug(`compaction capture failed: ${error.message}`));
      trackWrite(sessionId, write);
      return;
    }

    if (event.type === "user/message") {
      const config = loadConfig(process.env, { readOnly: true });
      const detail = readStateDetail(config.dataDir, sessionId);
      if (!captureEnabled(detail)) return;
      // Skip DSH synthetic user-role messages (e.g., <system-reminder>, <available_skills>)
      const srcKind = typeof data.source === "string" ? data.source : data.source?.kind;
      if (srcKind && srcKind !== "human" && srcKind !== "user") return;
      const rawContent = data.content ?? data.message?.content ?? event.message?.content ?? event.content ?? "";
      const cleaned = stripInjectedEverosContext(extractText(rawContent));
      if (!cleaned || /^<system-reminder>/i.test(cleaned) || parseCommand(cleaned)) return;
      // DSH may re-identify a queued message when pre-step context changes it.
      // Capture uses the durable id; carry the original authorization across
      // without granting a newer privacy generation to an in-flight turn.
      const queuedTurnId = activeTurnBySession.get(sessionId);
      const turnId = data.id ?? event.message?.id ?? event.id ?? seqId ?? queuedTurnId;
      const auth = queuedTurnId ? detail.state.turnAuth?.[queuedTurnId] : null;
      if (turnId && queuedTurnId !== turnId && auth) {
        const saved = recordTurnAuth(config.dataDir, sessionId, turnId, auth);
        if (!saved.ok || !saved.written) {
          debug("could not preserve queued turn authorization; skipping capture");
          return;
        }
      }
      if (turnId) activeTurnBySession.set(sessionId, turnId);
      pushSessionEventMessage(sessionId, {
        role: "user",
        content: cleaned,
        id: data.id ?? event.message?.id ?? event.id ?? seqId,
        turnId,
        ts: eventTs,
        entryIndex: event.seq,
      });
      return;
    }
    if (event.type === "assistant/message") {
      const config = loadConfig(process.env, { readOnly: true });
      const detail = readStateDetail(config.dataDir, sessionId);
      if (!captureEnabled(detail)) return;
      const msg = data.message ?? event.message ?? data;
      pushSessionEventMessage(sessionId, {
        role: "assistant",
        content: msg?.content ?? event.content ?? "",
        toolCalls: msg?.tool_calls ?? msg?.toolCalls ?? event.toolCalls,
        id: msg?.id ?? event.id ?? seqId,
        ts: eventTs,
        entryIndex: event.seq,
      });
      return;
    }
    if (event.type === "tool/result") {
      const config = loadConfig(process.env, { readOnly: true });
      const detail = readStateDetail(config.dataDir, sessionId);
      if (!captureEnabled(detail)) return;
      const msg = data.message ?? event.message ?? data;
      pushSessionEventMessage(sessionId, {
        role: "tool",
        content: msg?.content ?? event.content ?? "",
        toolCallId: msg?.toolCallId ?? msg?.callId ?? msg?.tool_call_id ?? event.toolCallId,
        id: msg?.id ?? event.id ?? seqId,
        ts: eventTs,
        entryIndex: event.seq,
      });
      return;
    }
    if (event.type === "turn/end") {
      const readOnlyCfg = loadConfig(process.env, { readOnly: true });
      if (!isConnected(readOnlyCfg)) {
        clearTurnBuffer(sessionId);
        return;
      }
      const turnId = activeTurnBySession.get(sessionId) ?? null;
      const turnKey = `${sessionId}:turn-${data.turn ?? event.turn ?? Date.now()}`;
      // Detach synchronously so a subsequent turn cannot enter this read.
      const read = takeSessionTurn(sessionId);
      const cwd = sessionCwds.get(sessionId) ?? process.cwd();
      const writePromise = isConfirmedPrimarySession(sessionId, session)
        .then((isPrimary) => {
          if (!isPrimary) {
            clearSessionEvents(sessionId);
            return 0;
          }
          const config = loadConfig();
          return recordLive({
            config, hostSessionId: sessionId, cwd, turnId, debug, scheduleIdleTimer: true,
          }, async () => {
            if (!read({ userId: config.subject ?? "user", agentId: AGENT_NAME, turnKey }).length) return;
            const scan = await scanCompactions(sessionId);
            const capturedTurn = turnId ?? scan.turnOrder.at(-1);
            const tagged = turnToTaggedMessages(scan, capturedTurn, {
              userId: config.subject ?? "user", agentId: AGENT_NAME,
            });
            if (!tagged.length) return;
            return { scan, transcriptPath: sessionId, turnId: capturedTurn, tagged };
          });
        })
        .catch((error) => debug(`turn/end capture failed: ${error.message}`));
      trackWrite(sessionId, writePromise);
    }
  });

  const finalizeSession = async (sessionId, ending, obj) => {
    try {
      const pending = pendingWrites.get(sessionId);
      if (pending?.size) {
        await Promise.allSettled([...pending]);
      }
      if (!(await isConfirmedPrimarySession(sessionId, obj))) {
        if (ending) {
          clearSessionEvents(sessionId);
          activeTurnBySession.delete(sessionId);
          noticed.delete(sessionId);
          sessionCwds.delete(sessionId);
          pendingWrites.delete(sessionId);
          subagentSessions.delete(sessionId);
          primarySessions.delete(sessionId);
        }
        return;
      }
      if (!ending) return; // session/flush is a persistence checkpoint; only seal on disposal
      const config = loadConfig();
      await finishRecording({ config, hostSessionId: sessionId, ending, debug });
      clearSessionEvents(sessionId);
      activeTurnBySession.delete(sessionId);
      noticed.delete(sessionId);
      sessionCwds.delete(sessionId);
      pendingWrites.delete(sessionId);
      subagentSessions.delete(sessionId);
      primarySessions.delete(sessionId);
      pruneState(config.dataDir);
    } catch (error) {
      debug(`finalizeSession failed: ${error.message}`);
    }
  };

  ctx.on("session/flush", async (session) => {
    if (!session) return;
    await finalizeSession(String(session.id ?? "dsh-session"), false, session);
  });

  ctx.on("agent/disposed", ({ agent } = {}) => {
    if (!agent) return;
    handoffTurns.delete(agentSessionId(agent));
    void finalizeSession(agentSessionId(agent), true, agent);
  });
}

export default { name, inject, apply };
