import { captureEnabled } from "./hooks/scripts/lib/session-policy.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isConnected, loadConfig } from "./hooks/scripts/lib/config.js";
import { endActivity, reportActivity } from "./hooks/scripts/lib/activity.js";
import { parseCommand, runCommand } from "./hooks/scripts/lib/commands.js";
import { literalInput } from "./hooks/scripts/lib/command-input.js";
import { invitationForAssistant, privateInput } from "./hooks/scripts/lib/private-input.js";
import { createClient, deadline } from "./hooks/scripts/lib/memory-api.js";
import {
  compactionMessage,
  firstCleanupStartIndex,
  observeHostCompaction,
  prepareCaptureGuard,
} from "./hooks/scripts/lib/generic-transcript.js";
import { extractText, parseTimestampMs, stripInjectedEverosContext } from "./hooks/scripts/lib/generic-turn.js";
import { sessionNotice } from "./hooks/scripts/lib/notice.js";
import { recall } from "./hooks/scripts/lib/recall.js";
import { writeCapturedTurn } from "./hooks/scripts/lib/generic-capture.js";
import { seal } from "./hooks/scripts/lib/session.js";
import { connectionKey, pruneState, readStateDetail, recordTurnAuth } from "./hooks/scripts/lib/state.js";
import { checkToolAllowed, isEverosToolName } from "./hooks/scripts/lib/tool-guard-core.js";
import { executeNativeTool, NATIVE_TOOLS } from "./hooks/scripts/lib/native-tools.js";
import {
  clearSessionEvents,
  clearTurnBuffer,
  drainSessionTurn,
  pushSessionEventMessage,
  recordCompaction,
  scanCompactions,
  setSessionHistoryReader,
  turnToTaggedMessages,
} from "./hooks/scripts/lib/transcript.js";
import {
  ACTIVITY_DEADLINE_MS,
  AGENT_NAME,
  CAPTURE_DEADLINE_MS,
  FLUSH_DISPATCH_MS,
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
 * - `ctx.commands.register`: exposes five human controls without a model turn
 * - `ctx.sessionQuery.readSession`: reads complete durable history for sync and privacy floors
 * - `agent/pre-step` (waterfall): intercepts legacy control text & injects recalled context
 * - `tools/pre-execute` (waterfall): enforces `/everos:off`, `/everos:personal`, and fail-closed guard
 * - `session/event`: buffers `user/message`, `assistant/message`, `tool/result`, compaction events,
 *   and writes turns on `turn/end`
 * - `session/flush` & `agent/disposed`: awaits pending writes; seals session & ends live activity on dispose
 * - `ctx.tools.register`: registers the full consolidated EverOS native toolset (memory, governance, collab, and workspace tools)
 */
export function apply(ctx) {
  const noticed = new Set();
  const sessionCwds = new Map();
  const activeTurnBySession = new Map();
  const pendingWrites = new Map(); // sessionId -> Set<Promise>
  let stepSeq = 0;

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
    if (loadConfig().debug) process.stderr.write(`[everos:dsh] ${msg}\n`);
  };

  const bindHistory = (agent) => {
    const sessionId = agentSessionId(agent);
    if (ctx.sessionQuery?.readSession) {
      setSessionHistoryReader(sessionId, async () => {
        const snapshot = await ctx.sessionQuery.readSession(sessionId);
        if (snapshot?.session?.id !== sessionId) throw new Error("DSH returned history for another session");
        return snapshot;
      });
    }
    return sessionId;
  };

  const controls = {
    off: "Stop uploading this session to EverOS",
    on: "Resume EverOS for new messages in this session",
    personal: "Keep this session in personal memory only",
    profile: "List, select, add or remove saved EverOS connections",
    confirm: "Confirm a changed identity",
    web: "Open EverOS or confirm a browser sign-in with six digits",
    status: "Show this session's EverOS upload state and destination",
    sync: "Explicitly upload this session's complete local history",
  };
  if (ctx.commands?.register) {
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
            const config = loadConfig();
            if (name === "sync" || name === "on") {
              if (!ctx.sessionQuery?.readSession) throw new Error("DSH session history service is unavailable; settings were not changed");
              const before = readStateDetail(config.dataDir, sessionId);
              if (!before.ok) throw new Error("session state is unreadable; settings were not changed");
              await scanCompactions(sessionId);
              signal?.throwIfAborted();
              const current = readStateDetail(config.dataDir, sessionId);
              if (!current.ok || (current.state.privacyGen ?? 0) !== (before.state.privacyGen ?? 0)) {
                throw new Error("session privacy settings changed while reading history; retry the command");
              }
            }
            const result = await runCommand(command, {
              session_id: sessionId, cwd: agentCwd(agent), transcript_path: sessionId,
            }, { config, debug });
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
    for (const def of NATIVE_TOOLS) {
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
          const res = await executeNativeTool(def.name, args ?? {}, {
            cwd: agentCwd(agent),
            hostSessionId: agentSessionId(agent),
            signal: exec?.signal,
          });
          return { ok: res.ok, text: res.text };
        },
      });
    }
  }

  ctx.on("agent/created", ({ agent } = {}) => {
    if (!agent) return;
    const sid = bindHistory(agent);
    const explicit = agent?.cwd ?? agent?.session?.header?.cwd ?? agent?.session?.meta?.cwd;
    if (explicit || !sessionCwds.has(sid)) {
      sessionCwds.set(sid, explicit ?? process.cwd());
    }
  });

  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind !== "enter") return decision;
    try {
      const config = loadConfig();
      const sessionId = bindHistory(payload?.agent);
      const cwd = agentCwd(payload?.agent, sessionCwds.get(sessionId));
      sessionCwds.set(sessionId, cwd);
      const msgs = Array.isArray(decision.messages) ? decision.messages : [];
      const userMsgs = msgs.filter(isUserMessage);
      const prompt = userMsgs.map((m) => extractText(m?.content)).filter(Boolean).join("\n").trim();
      const chunks = [];

      // Legacy plain-text forms use the same human registry and never need a model reply.
      const command = parseCommand(prompt);
      const privateMessage = privateInput(prompt);
      if (privateMessage && invitationForAssistant(prompt)) return decision;
      if ((privateMessage || ["profile", "confirm", "web"].includes(command?.name)) &&
          (!ctx.commands?.execute || userMsgs.length !== 1 || userMsgs[0].source?.kind !== "human")) {
        return { kind: "reject" };
      }
      if (privateMessage && !command) {
        // Pre-step is too late to submit an invitation as a new command:
        // doing so would copy the raw credential into the command ledger.
        return { kind: "reject" };
      }
      if (command && ctx.commands?.execute) {
        // Preserve the exact suffix, including invalid sync options, for registry validation.
        const line = command.name === "web" ? (command.error ? "/everos-web invalid" : ("/everos-web " + (command.code ?? "")).trim()) : literalInput(prompt).replace(/^(?:[/$]everos:|\/?everos\s+)(off|on|personal|status|sync|confirm|profile)/i, "/everos-$1");
        try {
          await ctx.commands.execute(payload.agent, line, [], payload.signal ?? new AbortController().signal);
        } catch {
          return { kind: "reject" };
        }
        return { kind: "reject" };
      }

      if (!noticed.has(sessionId)) {
        noticed.add(sessionId);
        const notice = await sessionNotice({ session_id: sessionId, cwd }, { config, debug, nativeOnly: true });
        if (notice?.message) chunks.push(notice.message);
        if (notice?.context) chunks.push(notice.context);
      }

      if (prompt) {
        const cmd = parseCommand(prompt);
        if (cmd) {
          const res = await runCommand(
            cmd,
            { session_id: sessionId, cwd, prompt, transcript_path: sessionId },
            { config, debug },
          );
          if (res?.stop) chunks.push(`[EverOS command result — tell the user verbatim]\n${res.stop}`);
          if (res?.additionalContext) chunks.push(res.additionalContext);
        } else {
          stepSeq += 1;
          const turnId = userMsgs.at(-1)?.id ?? `dsh_${Date.now()}_${stepSeq}`;
          activeTurnBySession.set(sessionId, turnId);
          const recalled = await recall(
            { session_id: sessionId, cwd, prompt, prompt_id: turnId, transcript_path: sessionId },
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
      const config = loadConfig();
      const deny = checkToolAllowed(toolName, exec?.args ?? exec?.arguments ?? {}, agentSessionId(exec?.agent), config);
      if (deny) return { kind: "deny", reason: deny };
    }
    return next();
  });

  ctx.on("session/event", (session, event) => {
    if (!session || !event?.type) return;
    const sessionId = String(session.id ?? "dsh-session");
    if (session.meta?.cwd) sessionCwds.set(sessionId, session.meta.cwd);
    const data = event.data && typeof event.data === "object" ? event.data : {};
    const eventTs = event.time ?? event.ts ?? Date.now();
    const seqId = event.seq !== undefined ? `seq_${event.seq}` : undefined;

    if (event.type === "compaction/summary" || event.type === "session/compacted" || event.type === "context/compacted" || event.type === "compaction") {
      const config = loadConfig();
      const detail = readStateDetail(config.dataDir, sessionId);
      const connKey = connectionKey(config);
      const cmp = recordCompaction(sessionId, {
        id: data.compactionId ?? data.id ?? event.id ?? seqId,
        entryIndex: event.seq,
        ts: parseTimestampMs(eventTs),
        summary: detail.ok && detail.state.hadOffGap ? "" : (data.summary ?? data.content ?? ""),
      });
      if (cmp) {
        observeHostCompaction(config.dataDir, sessionId, cmp, { fileId: `mem:dsh:${sessionId}`, connKey });
        if (isConnected(config) && captureEnabled(detail)) {
          const cwd = sessionCwds.get(sessionId) ?? process.cwd();
          const client = createClient(config);
          const hasSeq = Number.isInteger(event.seq);
          const writePromise = scanCompactions(sessionId).then((scan) => {
            const firstCleanup = firstCleanupStartIndex(scan);
            const blank = Boolean(detail.state.hadOffGap)
              || (hasSeq ? cmp.entryIndex >= firstCleanup : firstCleanup < Infinity);
            const cmpMsg = compactionMessage(cmp, { empty: blank });
            return writeCapturedTurn(client, {
              guard: { state: detail.state, privacyGen: detail.state.privacyGen ?? 0, connKey },
              scan, transcriptPath: sessionId,
              tagged: [{ message: cmpMsg, entryIndex: cmp.entryIndex, compactionId: cmp.id }],
              hostSessionId: sessionId, dataDir: config.dataDir, cwd, memory: config.memory,
              signal: deadline(FLUSH_DISPATCH_MS), debug,
            });
          })
            .catch((error) => debug(`compaction capture failed: ${error.message}`));
          trackWrite(sessionId, writePromise);
        }
      }
      return;
    }

    if (event.type === "user/message") {
      const config = loadConfig();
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
      const config = loadConfig();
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
      const config = loadConfig();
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
      const config = loadConfig();
      if (!isConnected(config)) {
        clearTurnBuffer(sessionId);
        return;
      }
      const turnId = activeTurnBySession.get(sessionId) ?? null;
      const turnKey = `${sessionId}:turn-${data.turn ?? event.turn ?? Date.now()}`;
      const messages = drainSessionTurn(sessionId, {
        userId: config.subject ?? "user",
        agentId: AGENT_NAME,
        turnKey,
      });
      if (!messages.length) return;
      const cwd = sessionCwds.get(sessionId) ?? process.cwd();
      const client = createClient(config);
      const writePromise = scanCompactions(sessionId).then((scan) => {
        const capturedTurn = turnId ?? scan.turnOrder.at(-1);
        const guard = prepareCaptureGuard(config.dataDir, sessionId, config, {
          turnId: capturedTurn, scan, transcriptPath: sessionId,
        });
        if (!guard.ok) return 0;
        const tagged = turnToTaggedMessages(scan, capturedTurn, {
          userId: config.subject ?? "user", agentId: AGENT_NAME,
        });
        if (!tagged.length) return 0;
        return writeCapturedTurn(client, {
          guard, scan, transcriptPath: sessionId, turnId: capturedTurn, tagged,
          hostSessionId: sessionId, dataDir: config.dataDir, cwd, memory: config.memory,
          signal: deadline(CAPTURE_DEADLINE_MS), debug, config, scheduleIdleTimer: true,
        });
      })
        .then(async (committed) => {
          if (committed > 0 && config.memory !== "agent_memory") {
            return reportActivity(client, {
              hostSessionId: sessionId,
              dataDir: config.dataDir,
              cwd,
              prompt: messages.find((m) => m.role === "user")?.content,
              signal: deadline(ACTIVITY_DEADLINE_MS),
              debug,
            });
          }
        })
        .catch((error) => debug(`turn/end capture failed: ${error.message}`));
      trackWrite(sessionId, writePromise);
    }
  });

  const finalizeSession = async (sessionId, ending) => {
    try {
      const pending = pendingWrites.get(sessionId);
      if (pending?.size) {
        await Promise.allSettled([...pending]);
      }
      if (!ending) return; // session/flush is a persistence checkpoint; only seal on disposal
      const config = loadConfig();
      const detail = readStateDetail(config.dataDir, sessionId);
      if (isConnected(config) && captureEnabled(detail)) {
        const client = createClient(config);
        await seal(client, { hostSessionId: sessionId, dataDir: config.dataDir, memory: config.memory, signal: deadline(FLUSH_DISPATCH_MS), debug }).catch(() => {});
        if (config.memory !== "agent_memory") {
          await endActivity(client, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug });
        }
      }
      clearSessionEvents(sessionId);
      activeTurnBySession.delete(sessionId);
      noticed.delete(sessionId);
      sessionCwds.delete(sessionId);
      pendingWrites.delete(sessionId);
      pruneState(config.dataDir);
    } catch (error) {
      debug(`finalizeSession failed: ${error.message}`);
    }
  };

  ctx.on("session/flush", async (session) => {
    if (!session) return;
    await finalizeSession(String(session.id ?? "dsh-session"), false);
  });

  ctx.on("agent/disposed", ({ agent } = {}) => {
    if (!agent) return;
    void finalizeSession(agentSessionId(agent), true);
  });
}

export default { name, inject, apply };
