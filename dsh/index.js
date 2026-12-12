import { isConnected, loadConfig } from "./hooks/scripts/lib/config.js";
import { endActivity, reportActivity } from "./hooks/scripts/lib/activity.js";
import { parseCommand, runCommand } from "./hooks/scripts/lib/commands.js";
import { createClient, deadline } from "./hooks/scripts/lib/everos.js";
import { extractText, stripInjectedEverosContext } from "./hooks/scripts/lib/generic-turn.js";
import { sessionNotice } from "./hooks/scripts/lib/notice.js";
import { recall } from "./hooks/scripts/lib/recall.js";
import { seal, writeTurn } from "./hooks/scripts/lib/session.js";
import { pruneState, readState } from "./hooks/scripts/lib/state.js";
import { checkToolAllowed, isEverosToolName } from "./hooks/scripts/lib/tool-guard-core.js";
import { executeNativeTool, NATIVE_TOOLS } from "./hooks/scripts/lib/native-tools.js";
import {
  clearSessionEvents,
  clearTurnBuffer,
  drainSessionTurn,
  pushSessionEventMessage,
} from "./hooks/scripts/lib/transcript.js";
import {
  ACTIVITY_DEADLINE_MS,
  AGENT_NAME,
  CAPTURE_DEADLINE_MS,
  FLUSH_DISPATCH_MS,
} from "./hooks/scripts/lib/constants.js";

export const name = "everos";
export const inject = ["tools"];

const TEXT_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    text: { type: "string" },
  },
  required: ["ok", "text"],
};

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
 * - `agent/pre-step` (waterfall): intercepts `/everos:*` commands & injects recalled context
 * - `tools/pre-execute` (waterfall): enforces `/everos:off` and `/everos:personal` tool guard
 * - `session/event`: buffers `user/message`, `assistant/message`, `tool/result` and writes turn on `turn/end`
 * - `session/flush`: awaits pending turn writes (checkpoint only)
 * - `agent/disposed`: seals session & ends live activity
 * - `ctx.tools.register`: registers `everos_join`, `everos_status`, `everos_memory_search`, `everos_project_context`
 */
export function apply(ctx) {
  const noticed = new Set();
  const sessionCwds = new Map();
  const pendingWrites = new Map(); // sessionId -> Set<Promise>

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
    const sid = agentSessionId(agent);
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
      const sessionId = agentSessionId(payload?.agent);
      const cwd = agentCwd(payload?.agent, sessionCwds.get(sessionId));
      sessionCwds.set(sessionId, cwd);
      const msgs = Array.isArray(decision.messages) ? decision.messages : [];
      const userMsgs = msgs.filter(isUserMessage);
      const prompt = userMsgs.map((m) => extractText(m?.content)).filter(Boolean).join("\n").trim();
      const chunks = [];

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
          const recalled = await recall({ session_id: sessionId, cwd, prompt, transcript_path: sessionId }, { config, debug });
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

    if (event.type === "user/message") {
      const config = loadConfig();
      if (!readState(config.dataDir, sessionId).upload) return;
      // Skip DSH synthetic user-role messages (e.g., <system-reminder>, <available_skills>)
      const srcKind = typeof data.source === "string" ? data.source : data.source?.kind;
      if (srcKind && srcKind !== "human" && srcKind !== "user") return;
      const rawContent = data.content ?? data.message?.content ?? event.message?.content ?? event.content ?? "";
      const cleaned = stripInjectedEverosContext(extractText(rawContent));
      if (!cleaned || /^<system-reminder>/i.test(cleaned) || parseCommand(cleaned)) return;
      pushSessionEventMessage(sessionId, {
        role: "user",
        content: cleaned,
        id: data.id ?? event.message?.id ?? event.id ?? seqId,
        ts: eventTs,
      });
      return;
    }
    if (event.type === "assistant/message") {
      const config = loadConfig();
      if (!readState(config.dataDir, sessionId).upload) return;
      const msg = data.message ?? event.message ?? data;
      pushSessionEventMessage(sessionId, {
        role: "assistant",
        content: msg?.content ?? event.content ?? "",
        toolCalls: msg?.tool_calls ?? msg?.toolCalls ?? event.toolCalls,
        id: msg?.id ?? event.id ?? seqId,
        ts: eventTs,
      });
      return;
    }
    if (event.type === "tool/result") {
      const config = loadConfig();
      if (!readState(config.dataDir, sessionId).upload) return;
      const msg = data.message ?? event.message ?? data;
      pushSessionEventMessage(sessionId, {
        role: "tool",
        content: msg?.content ?? event.content ?? "",
        toolCallId: msg?.toolCallId ?? msg?.callId ?? msg?.tool_call_id ?? event.toolCallId,
        id: msg?.id ?? event.id ?? seqId,
        ts: eventTs,
      });
      return;
    }
    if (event.type === "turn/end") {
      const config = loadConfig();
      if (!isConnected(config) || !readState(config.dataDir, sessionId).upload) {
        clearTurnBuffer(sessionId);
        return;
      }
      const turnKey = `${sessionId}:turn-${data.turn ?? event.turn ?? Date.now()}`;
      const messages = drainSessionTurn(sessionId, {
        userId: config.subject ?? "user",
        agentId: AGENT_NAME,
        turnKey,
      });
      if (!messages.length) return;
      const cwd = sessionCwds.get(sessionId) ?? process.cwd();
      const client = createClient(config);
      const writePromise = writeTurn(client, {
        hostSessionId: sessionId,
        dataDir: config.dataDir,
        cwd,
        messages,
        signal: deadline(CAPTURE_DEADLINE_MS),
        debug,
      })
        .then((committed) => {
          if (committed > 0) {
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
      if (isConnected(config) && readState(config.dataDir, sessionId).upload) {
        const client = createClient(config);
        await seal(client, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug }).catch(() => {});
        await endActivity(client, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug });
      }
      clearSessionEvents(sessionId);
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
