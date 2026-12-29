import { requiresTranscriptFloor } from "./hooks/scripts/lib/session-policy.js";
import { isConnected, loadConfig } from "./hooks/scripts/lib/config.js";
import { parseCommand, runCommand } from "./hooks/scripts/lib/commands.js";
import { consumePrivateInput, invitationForAssistant, privateInput } from "./hooks/scripts/lib/private-input.js";
import { readLegacyAliases } from "./hooks/scripts/lib/history-ids.js";
import {
  compactionMessage,
  firstCleanupStartIndex,
} from "./hooks/scripts/lib/generic-transcript.js";
import { parseTimestampMs, toEverosTurnMessages } from "./hooks/scripts/lib/generic-turn.js";
import { handoffPrompt, parseHandoffRequest, sessionNotice, verifiedHandoff } from "./hooks/scripts/lib/notice.js";
import { recall } from "./hooks/scripts/lib/recall.js";
import { finishRecording, recordLive } from "./hooks/scripts/lib/recording.js";
import { connectionKey, pruneState, readStateDetail, recordTurnAuth } from "./hooks/scripts/lib/state.js";
import { checkToolAllowed, isEverosToolName } from "./hooks/scripts/lib/tool-guard-core.js";
import { hostLocale } from "./hooks/scripts/lib/host-input.js";
import { executeNativeTool, nativeTools } from "./hooks/scripts/lib/native-tools.js";
import { clearSessionHistory, recordCompaction, rememberTurn, replaceHostBranch, scanCompactions, scanToTaggedMessages } from "./hooks/scripts/lib/transcript.js";
import {
  AGENT_NAME,
} from "./hooks/scripts/lib/constants.js";

/**
 * EverOS 2.0 native Pi Coding Agent extension (zero external dependencies, Node 20+ ESM).
 *
 * Wired hooks & APIs:
 * - `session_start`: show pending handoffs in trusted terminal sessions
 * - `before_agent_start`: session notice + EverOS memory recall -> `{ systemPrompt }`
 * - `tool_call`: enforces `/everos personal`, scope isolation, and fail-closed tool guard
 * - `agent_end`: writes completed turn from `event.messages` + updates privacy-safe `before`
 * - `session_compact`: records the persisted compaction, resets local ledger, and seals session
 * - `session_shutdown`: seals session + ends activity
 * - `registerCommand("everos", ...)`: `/everos status|off|on|personal|sync|handoff-new`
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
  const isSubagentContext = (ctx, event) => {
    if (event?.primary === false || event?.isSubagent === true || ctx?.isSubagent === true) return true;
    const sm = ctx?.sessionManager;
    return Boolean(sm && typeof sm.isPersisted === "function" && sm.isPersisted() === false);
  };
  const debug = (msg) => {
    if (loadConfig(process.env, { readOnly: true }).debug) process.stderr.write(`[everos:pi] ${msg}\n`);
  };

  const visibleSession = ctx => ctx.mode === "tui" && ctx.hasUI && ctx.isProjectTrusted?.() === true &&
    ctx.cwd && ctx.sessionManager?.getSessionId?.() && !isSubagentContext(ctx);
  const handoffInput = ctx => ({ session_id: sessionIdOf(ctx), cwd: ctx.cwd });
  const unavailable = "EverOS：无法确认唯一的待接手任务。请核对账号和项目，有多条时请用 /everos handoff-new task:任务ID。";

  // The first command may run before the first model turn. Only a trusted
  // terminal can show this notice. Re-fetch model context at turn time so a
  // change of connection or recording scope cannot replay an old overview.
  pi.on("session_start", async (event = {}, ctx = {}) => {
    if (isSubagentContext(ctx, event) || !visibleSession(ctx)) return;
    try {
      const config = loadConfig(process.env, { readOnly: true });
      if (!isConnected(config)) return;
      const notice = await sessionNotice(handoffInput(ctx), {config, debug, nativeOnly:true, startupDisplay:true});
      if (notice?.handoffSnapshot && config.isCurrent?.() !== false) {
        ctx.ui.notify(notice.message.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ""), "info");
      }
    } catch { debug("Pi startup handoff unavailable"); }
  });

  let switching = false;
  async function openHandoff(ctx, id, manual = false) {
    if (switching) return;
    switching = true;
    let switched = false;
    let fallback = unavailable;
    try {
      const source = handoffInput(ctx);
      const config = loadConfig(process.env, { readOnly: true });
      const key = connectionKey(config);
      let before = readStateDetail(config.dataDir, source.session_id).state.handoffReceipt;
      const canSwitch = !manual && visibleSession(ctx) && typeof ctx.newSession === "function" &&
        typeof ctx.waitForIdle === "function";
      if (canSwitch) await ctx.waitForIdle();
      // Older clients may receive the command before any startup event.
      if (!before && !canSwitch && isConnected(config) && ctx.isProjectTrusted?.() !== false) {
        before = (await sessionNotice(source, {config, debug, nativeOnly:true})).handoffSnapshot;
      }
      const target = await verifiedHandoff(source, config, before, id);
      if (!target) return ctx.ui?.notify?.(unavailable, "warning");
      const prompt = handoffPrompt(target);
      fallback = "EverOS：请在同一项目用 /new 新建对话，再发送以下内容。\n" + prompt;
      if (!canSwitch || !visibleSession(ctx) || ctx.cwd !== source.cwd || sessionIdOf(ctx) !== source.session_id ||
          ctx.isIdle?.() === false) return ctx.ui?.notify?.(fallback, "info");
      const result = await ctx.newSession({
        // Pi has retired the previous extension and called session_start on
        // the replacement. Only this callback's context can address it.
        withSession: async fresh => {
          if (switched) return;
          switched = true;
          try {
            const next = loadConfig(process.env, { readOnly: true });
            if (!visibleSession(fresh) || fresh.cwd !== source.cwd || sessionIdOf(fresh) === source.session_id ||
                connectionKey(next) !== key ||
                !await verifiedHandoff(handoffInput(fresh), next, before, target.task)) {
              return fresh.ui?.notify?.(unavailable, "warning");
            }
            if (typeof fresh.sendUserMessage !== "function" || fresh.isIdle?.() === false ||
                fresh.sessionManager.getBranch?.().some(entry => entry.type === "message")) {
              return fresh.ui?.notify?.(fallback, "warning");
            }
            try { await fresh.sendUserMessage(prompt); }
            catch { fresh.ui?.notify?.("EverOS：请先确认新会话是否已收到指令，避免重复领取。\n" + prompt, "warning"); }
          } catch { fresh.ui?.notify?.(unavailable, "warning"); }
        },
      });
      if (result?.cancelled) ctx.ui.notify("EverOS：已取消新会话接手，原会话未领取。", "info");
    } catch {
      if (!switched) ctx.ui?.notify?.(fallback, "warning");
    } finally {
      switching = false;
    }
  }

  const loadHostHistory = (ctx) => {
    if (typeof ctx?.sessionManager?.getBranch !== "function") throw new Error("Pi complete session history is unavailable; nothing was synced or enabled");
    const entries = ctx.sessionManager.getBranch();
    replaceHostBranch(sessionIdOf(ctx), entries);
    return entries;
  };

  for (const def of nativeTools(hostLocale(pi))) {
    pi.registerTool({
      name: def.name,
      label: def.label,
      description: def.description,
      promptSnippet: def.description,
      parameters: def.parameters,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        // TODO: inherit parent session privacy once Pi exposes a parent session ID
        // for subagent / non-persisted sessions.
        const res = await executeNativeTool(def.name, params, {
          cwd: cwdOf(ctx),
          hostSessionId: sessionIdOf(ctx),
          signal,
          primary: !isSubagentContext(ctx),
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
      description: "EverOS: /everos status | profile list | confirm <code> | off | on | personal | sync | web [code] | handoff-new [task:ID]",
      async handler(args, ctx) {
        const sessionId = sessionIdOf(ctx);
        const text = `/everos ${String(args ?? "").trim()}`.trim();
        if (/^\/everos handoff-new(?:\s|$)/.test(text)) {
          const request = /^\/everos handoff-new(?:[ \t]+(?:task:)?([A-Za-z0-9_-]{1,64}))?$/.exec(text);
          if (!request || isSubagentContext(ctx)) return ctx.ui?.notify?.(unavailable, "warning");
          return openHandoff(ctx, request[1] ?? null);
        }
        const cmd = parseCommand(text) ?? { name: "status", arg: "" };
        const subagent = isSubagentContext(ctx);
        if (subagent && cmd.name !== "off" && cmd.name !== "status") {
          const message = "EverOS: only primary persisted sessions can change connection, destination, or sync settings.";
          ctx?.ui?.notify?.(message, "info");
          return message;
        }
        const config = loadConfig(process.env, { readOnly: subagent || cmd.name === "status" || cmd.name === "off" });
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
          { config, debug, primary: !subagent },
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
    const request = parseHandoffRequest(text);
    const command = /^\/everos handoff-new(?:[ \t]+task:([A-Za-z0-9_-]{1,64}))?$/.exec(text);
    if (request || command) {
      if (isSubagentContext(ctx, event) || event.images?.length) return { action:"handled" };
      if (command && event.source === "extension") {
        // Older Pi releases ignore expandPromptTemplates. Keep the literal
        // command out of the model turn and give the manual fallback.
        await openHandoff(ctx, command[1] ?? null, true);
      } else if (request && event.source === "interactive") {
        if (visibleSession(ctx) && typeof pi.sendUserMessage === "function" && typeof pi.registerCommand === "function") {
          const suffix = request.id ? " task:" + request.id : "";
          try { pi.sendUserMessage("/everos handoff-new" + suffix, {expandPromptTemplates:true}); }
          catch { await openHandoff(ctx, request.id, true); }
        } else {
          await openHandoff(ctx, request.id, true);
        }
      }
      return { action:"handled" };
    }
    const cmd = parseCommand(text);
    const isSetupCmd = ["profile", "confirm", "web"].includes(cmd?.name);
    if (!isSetupCmd && !privateInput(text)) return;
    if (!isSetupCmd && invitationForAssistant(text)) return;
    const notify = message => ctx.ui?.notify?.(message, "info");
    if (isSubagentContext(ctx, event)) {
      notify("EverOS: use a persisted primary Pi session to connect or change settings.");
      return { action: "handled" };
    }
    try {
      if (event.source !== "interactive" || event.images?.length) {
        notify("EverOS: use the original invitation or command directly in the interactive assistant.");
      } else {
        const input = { session_id: sessionIdOf(ctx), cwd: cwdOf(ctx), prompt: text };
        const config = loadConfig();
        if (isSetupCmd) {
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
      if (isSubagentContext(ctx, event)) {
        debug("before_agent_start skipped (non-persisted or subagent session)");
        return undefined;
      }
      const sessionId = sessionIdOf(ctx);
      const cwd = cwdOf(ctx);
      const prompt = String(event.prompt ?? "").trim();
      const cmd = prompt ? parseCommand(prompt) : null;
      // Never approve a command synthesized after input expansion.
      if (privateInput(prompt)) {
        activeTurnBySession.delete(sessionId);
        if (sessionId && sessionId !== "unknown" && sessionId !== "default") {
          const roCfg = loadConfig(process.env, { readOnly: true });
          recordTurnAuth(roCfg.dataDir, sessionId, null, { denied: true, protect: true });
        }
        return;
      }
      if (["profile", "confirm", "web"].includes(cmd?.name)) return;
      const isReadOnlyCmd = cmd?.name === "status" || cmd?.name === "off";
      const config = isReadOnlyCmd ? loadConfig(process.env, { readOnly: true }) : loadConfig();
      const parts = [];

      const locale = hostLocale(event, ctx, pi);
      if (!isReadOnlyCmd && noticedSession !== sessionId) {
        noticedSession = sessionId;
        const notice = await sessionNotice({ session_id: sessionId, locale, cwd }, { config, debug, nativeOnly: true });
        if (notice?.message) parts.push(notice.message);
        if (notice?.context) parts.push(notice.context);
      }

      if (prompt) {
        const turnId = `pi_${Date.now()}_${turnSeq + 1}`;
        activeTurnBySession.set(sessionId, turnId);
        const recalled = await recall(
          { session_id: sessionId, locale, cwd, prompt, prompt_id: turnId, transcript_path: sessionId },
          { config, debug, prepareContext: () => {
            if (typeof ctx.sessionManager?.getBranch === "function") loadHostHistory(ctx);
          } },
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
    const config = loadConfig(process.env, { readOnly: true });
    const deny = checkToolAllowed(name, event.input ?? event.args ?? {}, sessionIdOf(ctx), config, { primary: !isSubagentContext(ctx, event) });
    if (deny) return { block: true, reason: deny };
    return undefined;
  });

  pi.on("agent_end", (event = {}, ctx = {}) => {
    if (isSubagentContext(ctx, event)) {
      debug("agent_end skipped (non-persisted or subagent session)");
      return undefined;
    }
    const sessionId = sessionIdOf(ctx);
    return trackWrite(
      sessionId,
      (async () => {
        try {
          const config = loadConfig();
          const cwd = cwdOf(ctx);
          const turnId = activeTurnBySession.get(sessionId);
          await recordLive({ config, hostSessionId: sessionId, cwd, turnId, debug, scheduleIdleTimer: true }, async () => {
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
              // The submitted run ID authorizes this callback. History keeps
              // its own stable turn IDs for checkpoints and explicit sync.
              return {
                scan, transcriptPath: sessionId, authTurnId: turnId ?? turns[0],
                turns: turns.map(id => ({ turnId: id, tagged: tagged.filter(row => row.turnId === id) })),
              };
            }
            turnSeq += 1;
            const { stamped, turnKey, duplicate } = rememberTurn(sessionId, raw, { turnId });
            if (!stamped.length) return;
            const effectiveTurnId = turnId ?? turnKey;
            const messages = toEverosTurnMessages(stamped, {
              userId: config.subject ?? "user",
              agentId: AGENT_NAME,
              turnKey,
            });
            if (!messages.length) return;
            const scan = await scanCompactions(sessionId);
            return { scan, transcriptPath: sessionId, turnId: effectiveTurnId, messages, duplicate };
          });
        } catch (error) {
          debug(`agent_end failed: ${error.message}`);
        }
      })(),
    );
  });

  const handleSeal = (ending) => async (event = {}, ctx = {}) => {
    try {
      const sessionId = sessionIdOf(ctx);
      if (isSubagentContext(ctx, event)) {
        if (ending) {
          clearSessionHistory(sessionId);
          pendingWrites.delete(sessionId);
        }
        debug(`${ending ? "session_shutdown" : "session_compact"} skipped (non-persisted or subagent session)`);
        return;
      }
      const config = loadConfig();
      const cwd = cwdOf(ctx);
      const pending = pendingWrites.get(sessionId);
      if (pending?.size) {
        await Promise.allSettled([...pending]);
      }
      if (!ending) {
        await recordLive({ config, hostSessionId: sessionId, cwd, debug }, async state => {
          let cmp;
          let scan;
          let blank = Boolean(state.hadOffGap);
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
          if (!cmp) return;
          return {
            compaction: cmp, scan, transcriptPath: sessionId,
            tagged: [{ message: compactionMessage(cmp, { empty: blank }), entryIndex: cmp.entryIndex, compactionId: cmp.id }],
          };
        }).catch(error => debug("compaction capture failed: " + error.message));
      }
      await finishRecording({ config, hostSessionId: sessionId, ending, debug });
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
