import { captureEnabled, requiresTranscriptFloor } from "./hooks/scripts/lib/session-policy.js";
import { isConnected, loadConfig } from "./hooks/scripts/lib/config.js";
import { endActivity, reportActivity } from "./hooks/scripts/lib/activity.js";
import { parseCommand, runCommand } from "./hooks/scripts/lib/commands.js";
import { consumePrivateInput, invitationForAssistant, privateInput } from "./hooks/scripts/lib/private-input.js";
import { createClient, deadline } from "./hooks/scripts/lib/memory-api.js";
import { readLegacyAliases } from "./hooks/scripts/lib/history-ids.js";
import {
  compactionMessage,
  firstCleanupStartIndex,
  observeHostCompaction,
  prepareCaptureGuard,
} from "./hooks/scripts/lib/generic-transcript.js";
import { parseTimestampMs, toEverosTurnMessages } from "./hooks/scripts/lib/generic-turn.js";
import { sessionNotice } from "./hooks/scripts/lib/notice.js";
import { recall } from "./hooks/scripts/lib/recall.js";
import { writeCapturedTurn } from "./hooks/scripts/lib/generic-capture.js";
import { seal } from "./hooks/scripts/lib/session.js";
import { connectionKey, pruneState, readStateDetail } from "./hooks/scripts/lib/state.js";
import { checkToolAllowed, isEverosToolName } from "./hooks/scripts/lib/tool-guard-core.js";
import { executeNativeTool, NATIVE_TOOLS } from "./hooks/scripts/lib/native-tools.js";
import { clearSessionHistory, recordCompaction, rememberTurn, replaceHostBranch, scanCompactions, scanToTaggedMessages } from "./hooks/scripts/lib/transcript.js";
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
 * - `session_compact`: records the persisted compaction, resets local ledger, and seals session
 * - `session_shutdown`: seals session + ends activity
 * - `registerCommand("everos", ...)`: `/everos status|off|on|personal|sync`
 * - `registerTool(...)`: full consolidated EverOS native toolset (memory, governance, collab, and workspace tools)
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

  const loadHostHistory = (ctx) => {
    if (typeof ctx?.sessionManager?.getBranch !== "function") throw new Error("Pi complete session history is unavailable; nothing was synced or enabled");
    const entries = ctx.sessionManager.getBranch();
    replaceHostBranch(sessionIdOf(ctx), entries);
    return entries;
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
          switchPrompt: async ({ question, label, choices }) => {
            if (!ctx?.hasUI || !ctx.ui) return "browser";
            if (choices) {
              if (typeof ctx.ui.select !== "function") return "browser";
              const answer = await ctx.ui.select(question, choices);
              return choices.includes(answer) && !signal?.aborted ? choices.indexOf(answer) : "unanswered";
            }
            if (typeof ctx.ui.confirm !== "function") return "browser";
            const answer = await ctx.ui.confirm(label, question);
            if (signal?.aborted || typeof answer !== "boolean") return "unanswered";
            return answer ? "here" : "cancel";
          },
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
      description: "EverOS memory controls: /everos status | profile list | confirm <code> | off | on | personal | sync | web [code]",
      async handler(args, ctx) {
        const config = loadConfig();
        const sessionId = sessionIdOf(ctx);
        const text = `/everos ${String(args ?? "").trim()}`.trim();
        const cmd = parseCommand(text) ?? { name: "status", arg: "" };
        const before = readStateDetail(config.dataDir, sessionId);
        if (requiresTranscriptFloor(cmd.name, before)) {
          try {
            const entries = loadHostHistory(ctx);
            if (cmd.name === "sync" && !cmd.error && isConnected(config)) {
              const aliases = await readLegacyAliases(config, sessionId, entries);
              replaceHostBranch(sessionId, entries, aliases);
            }
          }
          catch (error) {
            const message = `EverOS: ${error.message}.`;
            ctx?.ui?.notify?.(message, "info");
            return message;
          }
        }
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

  // Before expansion, Pi can consume a user's literal input without making a
  // model turn. A message injected by another extension is not user consent.
  pi.on("input", async (event = {}, ctx = {}) => {
    const text = String(event.text ?? "").trim();
    const cmd = parseCommand(text);
    if (!["profile", "confirm", "web"].includes(cmd?.name) && !privateInput(text)) return;
    if (invitationForAssistant(text)) return;
    const notify = message => ctx.ui?.notify?.(message, "info");
    try {
      if (event.source !== "interactive" || event.images?.length) {
        notify("EverOS: use the original invitation or command directly in the interactive assistant.");
      } else {
        const input = { session_id: sessionIdOf(ctx), cwd: cwdOf(ctx), prompt: text };
        const config = loadConfig();
        if (["profile", "confirm", "web"].includes(cmd?.name)) {
          notify((await runCommand(cmd, input, { config, debug })).stop);
        } else {
          notify(await consumePrivateInput(input, config, async ({ question, label, project }) => {
            if (!project || !ctx.hasUI || !ctx.ui?.confirm) return "browser";
            const answer = await ctx.ui.confirm(label, question);
            return answer === true ? "here" : answer === false ? "cancel" : "unanswered";
          }));
        }
      }
    } catch {
      notify("EverOS: check the connection status before trying again.");
    }
    return { action: "handled" };
  });

  pi.on("before_agent_start", async (event = {}, ctx = {}) => {
    try {
      const config = loadConfig();
      const sessionId = sessionIdOf(ctx);
      const cwd = cwdOf(ctx);
      const prompt = String(event.prompt ?? "").trim();
      // Never approve a command synthesized after input expansion.
      if (privateInput(prompt) || ["profile", "confirm", "web"].includes(parseCommand(prompt)?.name)) return;
      const parts = [];
      if (typeof ctx.sessionManager?.getBranch === "function") loadHostHistory(ctx);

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
          if (typeof ctx.sessionManager?.getBranch === "function") {
            // agent_end runs after Pi persists its messages. Match this run to
            // those entries, and use the same conversion as explicit sync.
            const entries = loadHostHistory(ctx);
            const indices = new Set(entries.flatMap((entry, index) => entry.type === "message" && raw.some((message) =>
              message === entry.message || (message.role === entry.message.role && message.timestamp === entry.message.timestamp
                && JSON.stringify(message.content) === JSON.stringify(entry.message.content))
            ) ? [index] : []));
            const scan = await scanCompactions(sessionId);
            const tagged = scanToTaggedMessages(scan, { userId: config.subject ?? "user", agentId: AGENT_NAME, includeCompactions: "none" })
              .filter((row) => indices.has(row.entryIndex));
            if (!tagged.length) return;
            const turns = [...new Set(tagged.map((row) => row.turnId).filter(Boolean))];
            const guard = prepareCaptureGuard(config.dataDir, sessionId, config, {
              // Pi creates the new user entry after before_agent_start, so
              // authorization uses the run ID until persisted entries exist.
              turnId: activeTurnBySession.get(sessionId) ?? turns[0], scan, transcriptPath: sessionId,
            });
            if (!guard.ok) return;
            const client = createClient(config);
            let committed = 0;
            for (const turnId of turns) {
              const turn = tagged.filter((row) => row.turnId === turnId);
              committed += await writeCapturedTurn(client, {
                guard, scan, transcriptPath: sessionId, turnId, tagged: turn,
                hostSessionId: sessionId, dataDir: config.dataDir, cwd, memory: config.memory,
                messages: turn.map((row) => row.message), signal: deadline(CAPTURE_DEADLINE_MS),
                debug, config, scheduleIdleTimer: true,
              });
            }
            if (committed > 0 && config.memory !== "agent_memory") {
              await reportActivity(client, { hostSessionId: sessionId, dataDir: config.dataDir, cwd,
                prompt: tagged.find((row) => row.message.role === "user")?.message.content,
                signal: deadline(ACTIVITY_DEADLINE_MS), debug });
            }
            return;
          }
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
        let cmp;
        let scan;
        let blank = Boolean(detail.ok && detail.state.hadOffGap);
        if (typeof ctx.sessionManager?.getBranch === "function") {
          loadHostHistory(ctx);
          scan = await scanCompactions(sessionId);
          cmp = scan.compactions.at(-1);
          if (cmp && cmp.entryIndex >= firstCleanupStartIndex(scan)) blank = true;
          if (cmp && blank) cmp = { ...cmp, summary: "" };
        } else {
          const preScan = await scanCompactions(sessionId);
          if (firstCleanupStartIndex(preScan) < Infinity) blank = true;
          cmp = recordCompaction(sessionId, {
            id: event?.id ?? event?.compactionId,
            ts: parseTimestampMs(event?.timestamp),
            summary: blank ? "" : (event?.summary ?? ""),
          });
          scan = await scanCompactions(sessionId);
        }
        if (cmp) {
          observeHostCompaction(config.dataDir, sessionId, cmp, { fileId: `mem:pi:${sessionId}`, connKey });
          if (isConnected(config) && captureEnabled(detail)) {
            const client = createClient(config);
            const cmpMsg = compactionMessage(cmp, { empty: blank });
            await writeCapturedTurn(client, {
              guard: { state: detail.state, privacyGen: detail.state.privacyGen ?? 0, connKey },
              scan, transcriptPath: sessionId,
              tagged: [{ message: cmpMsg, entryIndex: cmp.entryIndex, compactionId: cmp.id }],
              hostSessionId: sessionId, dataDir: config.dataDir, cwd, memory: config.memory,
              signal: deadline(FLUSH_DISPATCH_MS), debug,
            }).catch((error) => debug(`compaction capture failed: ${error.message}`));
          }
        }
      }
      if (isConnected(config) && captureEnabled(detail)) {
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

  pi.on("session_before_compact", (event, ctx) => {
    if (typeof ctx?.sessionManager?.getBranch !== "function") return handleSeal(false)(event, ctx);
  });
  pi.on("session_compact", (event, ctx) => {
    if (typeof ctx?.sessionManager?.getBranch === "function") return handleSeal(false)(event, ctx);
  });
  pi.on("session_shutdown", handleSeal(true));
}
