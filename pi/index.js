import { isConnected, loadConfig } from "./hooks/scripts/lib/config.js";
import { endActivity, reportActivity } from "./hooks/scripts/lib/activity.js";
import { parseCommand, runCommand } from "./hooks/scripts/lib/commands.js";
import { createClient, deadline } from "./hooks/scripts/lib/everos.js";
import {
  observeHostCompaction,
  prepareCaptureGuard,
} from "./hooks/scripts/lib/generic-transcript.js";
import { parseTimestampMs, redactInviteCodes, toEverosTurnMessages } from "./hooks/scripts/lib/generic-turn.js";
import { sessionNotice } from "./hooks/scripts/lib/notice.js";
import { recall } from "./hooks/scripts/lib/recall.js";
import { writeCapturedTurn } from "./hooks/scripts/lib/generic-capture.js";
import { seal } from "./hooks/scripts/lib/session.js";
import { connectionKey, pruneState, readStateDetail } from "./hooks/scripts/lib/state.js";
import { checkToolAllowed, isEverosToolName } from "./hooks/scripts/lib/tool-guard-core.js";
import { executeNativeTool, NATIVE_TOOLS } from "./hooks/scripts/lib/native-tools.js";
import { clearSessionHistory, recordCompaction, rememberTurn, scanCompactions } from "./hooks/scripts/lib/transcript.js";
import {
  ACTIVITY_DEADLINE_MS,
  AGENT_NAME,
  CAPTURE_DEADLINE_MS,
  FLUSH_DISPATCH_MS,
} from "./hooks/scripts/lib/constants.js";

/**
 * EverOS 2.0 native Pi Coding Agent extension (zero external dependencies, Node 20+ ESM).
 *
 * Wired hooks & APIs:
 * - `before_agent_start`: session notice + EverOS memory recall -> `{ systemPrompt }`
 * - `tool_call`: enforces `/everos off`, `/everos personal`, and fail-closed tool guard
 * - `agent_end`: writes completed turn from `event.messages` + updates privacy-safe `before`
 * - `session_before_compact`: records compaction, resets local ledger, and seals session
 * - `session_shutdown`: seals session + ends activity
 * - `registerCommand("everos", ...)`: `/everos status|off|on|personal|sync`
 * - `registerTool(...)`: `everos_join`, `everos_status`, `everos_memory_search`, `everos_project_context`
 */
export default function everosPiExtension(pi) {
  let noticedSession = null;
  let turnSeq = 0;
  const activeTurnBySession = new Map();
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
    return promise;
  };

  const sessionIdOf = (ctx) =>
    ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionId ?? "pi-session";
  const cwdOf = (ctx) => ctx?.cwd ?? process.cwd();
  const debug = (msg) => {
    if (loadConfig().debug) process.stderr.write(`[everos:pi] ${msg}\n`);
  };

  for (const def of NATIVE_TOOLS) {
    pi.registerTool({
      name: def.name,
      label: def.label,
      description: def.description,
      promptSnippet: def.description,
      parameters: def.parameters,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const res = await executeNativeTool(def.name, params, {
          cwd: cwdOf(ctx),
          hostSessionId: sessionIdOf(ctx),
          signal,
        });
        if (!res.ok) throw new Error(res.text);
        return {
          content: [{ type: "text", text: res.text }],
          details: {},
        };
      },
    });
  }

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("everos", {
      description: "EverOS memory controls: /everos status | off | on | personal | sync",
      async handler(args, ctx) {
        const config = loadConfig();
        const sessionId = sessionIdOf(ctx);
        const text = `everos ${String(args ?? "").trim()}`.trim();
        const cmd = parseCommand(text) ?? { name: "status", arg: "" };
        const res = await runCommand(
          cmd,
          { session_id: sessionId, cwd: cwdOf(ctx), prompt: text, transcript_path: sessionId },
          { config, debug },
        );
        const msg = res?.stop ?? res?.systemMessage ?? "Done.";
        ctx?.ui?.notify?.(msg, "info");
        return msg;
      },
    });
  }

  pi.on("before_agent_start", async (event = {}, ctx = {}) => {
    try {
      const config = loadConfig();
      const sessionId = sessionIdOf(ctx);
      const cwd = cwdOf(ctx);
      const prompt = String(event.prompt ?? "").trim();
      const parts = [];

      if (noticedSession !== sessionId) {
        noticedSession = sessionId;
        const notice = await sessionNotice({ session_id: sessionId, cwd }, { config, debug, nativeOnly: true });
        if (notice?.message) parts.push(notice.message);
        if (notice?.context) parts.push(notice.context);
      }

      if (prompt) {
        const turnId = `pi_${Date.now()}_${turnSeq + 1}`;
        activeTurnBySession.set(sessionId, turnId);
        const recalled = await recall(
          { session_id: sessionId, cwd, prompt, prompt_id: turnId, transcript_path: sessionId },
          { config, debug },
        );
        if (recalled?.stop) {
          parts.push(`[EverOS command result — tell the user verbatim]\n${recalled.stop}`);
        } else {
          if (recalled?.systemMessage) parts.push(recalled.systemMessage);
          if (recalled?.additionalContext) parts.push(recalled.additionalContext);
        }
      }

      if (!parts.length) return undefined;
      const baseSystem = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
      const addition = parts.join("\n\n");
      return { systemPrompt: baseSystem ? `${baseSystem}\n\n${addition}` : addition };
    } catch (error) {
      debug(`before_agent_start failed: ${error.message}`);
      return undefined;
    }
  });

  pi.on("tool_call", async (event = {}, ctx = {}) => {
    const name = String(event.toolName ?? event.name ?? "");
    if (!isEverosToolName(name)) return undefined;
    const config = loadConfig();
    const deny = checkToolAllowed(name, event.input ?? event.args ?? {}, sessionIdOf(ctx), config);
    if (deny) return { block: true, reason: deny };
    return undefined;
  });

  pi.on("agent_end", (event = {}, ctx = {}) => {
    const sessionId = sessionIdOf(ctx);
    return trackWrite(
      sessionId,
      (async () => {
        try {
          const config = loadConfig();
          const cwd = cwdOf(ctx);
          if (!isConnected(config)) return;
          const raw = Array.isArray(event.messages) ? event.messages : [];
          if (!raw.length) return;
          const prevScan = await scanCompactions(sessionId);
          const turnId = activeTurnBySession.get(sessionId) ?? null;
          const guard = prepareCaptureGuard(config.dataDir, sessionId, config, {
            turnId,
            scan: prevScan,
            transcriptPath: sessionId,
          });
          if (!guard.ok) return;
          turnSeq += 1;
          const { stamped, turnKey, duplicate } = rememberTurn(sessionId, raw, { turnId });
          if (duplicate || !stamped.length) return;
          const effectiveTurnId = turnId ?? turnKey;
          const messages = toEverosTurnMessages(stamped, {
            userId: config.subject ?? "user",
            agentId: AGENT_NAME,
            turnKey,
          });
          if (!messages.length) return;
          const client = createClient(config);
          const captured = await scanCompactions(sessionId);
          const committed = await writeCapturedTurn(client, {
            guard, scan: captured, transcriptPath: sessionId,
            turnId: effectiveTurnId,
            hostSessionId: sessionId,
            dataDir: config.dataDir,
            cwd,
            memory: config.memory,
            messages,
            signal: deadline(CAPTURE_DEADLINE_MS),
            debug,
            config,
            scheduleIdleTimer: true,
          });
          if (committed > 0 && config.memory !== "agent_memory") {
            await reportActivity(client, {
              hostSessionId: sessionId,
              dataDir: config.dataDir,
              cwd,
              prompt: messages.find((m) => m.role === "user")?.content,
              signal: deadline(ACTIVITY_DEADLINE_MS),
              debug,
            });
          }
        } catch (error) {
          debug(`agent_end failed: ${error.message}`);
        }
      })(),
    );
  });

  const handleSeal = (ending) => async (event = {}, ctx = {}) => {
    try {
      const config = loadConfig();
      const sessionId = sessionIdOf(ctx);
      const cwd = cwdOf(ctx);
      const pending = pendingWrites.get(sessionId);
      if (pending?.size) {
        await Promise.allSettled([...pending]);
      }
      const detail = readStateDetail(config.dataDir, sessionId);
      const connKey = connectionKey(config);
      if (!ending) {
        const cmp = recordCompaction(sessionId, {
          id: event?.id ?? event?.compactionId,
          ts: parseTimestampMs(event?.timestamp),
          summary: detail.ok && detail.state.hadOffGap ? "" : (event?.summary ?? ""),
        });
        if (cmp) {
          observeHostCompaction(config.dataDir, sessionId, cmp, { fileId: `mem:pi:${sessionId}`, connKey });
          if (isConnected(config) && detail.ok && detail.state.upload) {
            const client = createClient(config);
            const cmpMsg = {
              message_id: cmp.id,
              role: "compaction",
              sender_id: "system",
              content: detail.state.hadOffGap ? "" : redactInviteCodes(cmp.summary),
              timestamp: cmp.ts,
            };
            await writeCapturedTurn(client, {
              guard: { state: detail.state, privacyGen: detail.state.privacyGen ?? 0, connKey },
              scan: await scanCompactions(sessionId), transcriptPath: sessionId,
              tagged: [{ message: cmpMsg, entryIndex: cmp.entryIndex, compactionId: cmp.id }],
              hostSessionId: sessionId, dataDir: config.dataDir, cwd, memory: config.memory,
              signal: deadline(FLUSH_DISPATCH_MS), debug,
            }).catch((error) => debug(`compaction capture failed: ${error.message}`));
          }
        }
      }
      if (isConnected(config) && detail.ok && detail.state.upload) {
        const client = createClient(config);
        if (ending && config.memory !== "agent_memory") {
          await endActivity(client, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug });
        }
        await seal(client, { hostSessionId: sessionId, dataDir: config.dataDir, memory: config.memory, signal: deadline(FLUSH_DISPATCH_MS), debug }).catch(() => {});
      }
      if (ending) {
        clearSessionHistory(sessionId);
        activeTurnBySession.delete(sessionId);
        pendingWrites.delete(sessionId);
        pruneState(config.dataDir);
      }
    } catch (error) {
      debug(`seal failed: ${error.message}`);
    }
  };

  pi.on("session_before_compact", handleSeal(false));
  pi.on("session_shutdown", handleSeal(true));
}
