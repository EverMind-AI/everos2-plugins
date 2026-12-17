import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isConnected, loadConfig } from "./hooks/scripts/lib/config.js";
import { endActivity, reportActivity } from "./hooks/scripts/lib/activity.js";
import { parseCommand, runCommand } from "./hooks/scripts/lib/commands.js";
import { createClient, deadline } from "./hooks/scripts/lib/everos.js";
import {
  observeHostCompaction,
  prepareCaptureGuard,
} from "./hooks/scripts/lib/generic-transcript.js";
import { extractText, parseTimestampMs, redactInviteCodes } from "./hooks/scripts/lib/generic-turn.js";
import { sessionNotice } from "./hooks/scripts/lib/notice.js";
import { recall } from "./hooks/scripts/lib/recall.js";
import { writeCapturedTurn } from "./hooks/scripts/lib/generic-capture.js";
import { seal } from "./hooks/scripts/lib/session.js";
import { connectionKey, pruneState, readStateDetail } from "./hooks/scripts/lib/state.js";
import { checkToolAllowed, isEverosToolName } from "./hooks/scripts/lib/tool-guard-core.js";
import { executeNativeTool, NATIVE_TOOLS } from "./hooks/scripts/lib/native-tools.js";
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
  ACTIVITY_DEADLINE_MS,
  AGENT_NAME,
  CAPTURE_DEADLINE_MS,
  COMMAND_DEADLINE_MS,
  FLUSH_DISPATCH_MS,
} from "./hooks/scripts/lib/constants.js";

const CONTROL_DESCRIPTIONS = {
  off: "Stop EverOS recall, saving, and memory tools for this session",
  on: "Resume EverOS from the next message, without uploading the off period",
  personal: "Keep this session in personal memory, without moving an existing team session",
  confirm: "Allow this assistant to share the default key after checking the identity",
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

export function jsonSchemaToZod(z, spec, { includeDescription = true } = {}) {
  if (!spec || typeof spec !== "object") {
    return typeof z.any === "function" ? z.any() : z.string();
  }
  const branches = Array.isArray(spec.anyOf)
    ? spec.anyOf
    : Array.isArray(spec.oneOf)
      ? spec.oneOf
      : null;
  let field;
  if (branches) {
    let nullable = false;
    const nonNull = [];
    for (const branch of branches) {
      if (branch && typeof branch === "object" && branch.type === "null") {
        nullable = true;
      } else {
        nonNull.push(jsonSchemaToZod(z, branch));
      }
    }
    if (nonNull.length === 0) field = typeof z.any === "function" ? z.any() : z.string();
    else if (nonNull.length === 1) field = nonNull[0];
    else field = typeof z.union === "function" ? z.union(nonNull) : nonNull[0];
    if (nullable && typeof field.nullable === "function") field = field.nullable();
  } else if (Array.isArray(spec.enum) && spec.enum.length > 0) {
    const allStrings = spec.enum.every((v) => typeof v === "string");
    if (allStrings && typeof z.enum === "function") {
      field = z.enum(spec.enum);
    } else if (typeof z.literal === "function" && typeof z.union === "function" && spec.enum.length >= 2) {
      field = z.union(spec.enum.map((v) => z.literal(v)));
    } else if (typeof z.literal === "function" && spec.enum.length === 1) {
      field = z.literal(spec.enum[0]);
    } else {
      field = z.string();
    }
  } else if (spec.type === "integer") {
    field = z.number().int();
  } else if (spec.type === "number") {
    field = z.number();
  } else if (spec.type === "boolean") {
    field = z.boolean();
  } else if (spec.type === "array") {
    const itemSchema = jsonSchemaToZod(z, spec.items);
    field = typeof z.array === "function"
      ? z.array(itemSchema)
      : (typeof z.any === "function" ? z.any() : z.string());
  } else if (spec.type === "object") {
    const hasProps = spec.properties && Object.keys(spec.properties).length > 0;
    if (hasProps && typeof z.object === "function") {
      field = z.object(buildZodArgs(z, spec));
      if (spec.additionalProperties === true && typeof field.passthrough === "function") {
        field = field.passthrough();
      }
    } else if (typeof z.record === "function") {
      const valSchema = typeof z.any === "function" ? z.any() : z.string();
      field = z.record(z.string(), valSchema);
    } else if (typeof z.any === "function") {
      field = z.any();
    } else {
      field = z.string();
    }
  } else {
    field = z.string();
  }
  if (includeDescription && spec.description && typeof field.describe === "function") {
    field = field.describe(spec.description);
  }
  return field;
}

export function buildZodArgs(z, parameters) {
  const required = new Set(Array.isArray(parameters?.required) ? parameters.required : []);
  const props = parameters?.properties ?? {};
  const args = {};
  for (const [key, spec] of Object.entries(props)) {
    let field = jsonSchemaToZod(z, spec, { includeDescription: false });
    if (!required.has(key) && typeof field.optional === "function") field = field.optional();
    if (spec?.description && typeof field.describe === "function") field = field.describe(spec.description);
    args[key] = field;
  }
  return args;
}

/**
 * EverOS 2.0 native OpenCode plugin (zero bundled dependencies, Node 20+ ESM).
 *
 * Hooks wired:
 * - `chat.message`: captures user prompts & runs `/everos:*` commands
 * - `experimental.chat.system.transform`: injects session notice + recalled EverOS memory
 * - `tool.execute.before`: enforces `/everos:off`, `/everos:personal`, and fail-closed guard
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
  const sessionState = new Map();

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
    if (loadConfig().debug) process.stderr.write(`[everos:opencode] ${msg}\n`);
  };

  async function loadHostHistory(sessionId) {
    if (!clientApi?.session?.messages) throw new Error("OpenCode's complete session history is unavailable; nothing was synced or enabled");
    const res = await clientApi.session.messages({ path: { id: sessionId }, signal: deadline(CAPTURE_DEADLINE_MS) });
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

  async function finishControl(message) {
    try {
      await clientApi?.tui?.showToast?.({
        body: { title: "EverOS", message, variant: "info", duration: 15000 },
        signal: deadline(COMMAND_DEADLINE_MS),
      });
    } catch (error) { debug(`command receipt unavailable: ${error.message}`); }
    throw new EverosCommandResult(message);
  }

  async function executeControl(command, sessionId, text) {
    if (!sessionId || typeof sessionId !== "string") return { stop: "EverOS: the host did not identify this session; no setting was changed." };
    const config = loadConfig();
    const before = readStateDetail(config.dataDir, sessionId);
    if (command.name === "sync" || (command.name === "on" && (!before.ok || !before.state.upload))) {
      try {
        await loadHostHistory(sessionId);
      } catch (error) {
        return { stop: `EverOS: ${error.message}.` };
      }
      const after = readStateDetail(config.dataDir, sessionId);
      if (before.ok !== after.ok || (before.state?.privacyGen ?? 0) !== (after.state?.privacyGen ?? 0)
          || connectionKey(config) !== connectionKey(loadConfig())) {
        return { stop: "EverOS: command cancelled because the session or connection changed while reading history." };
      }
    }
    return runCommand(command, { session_id: sessionId, cwd: baseCwd, prompt: text, transcript_path: sessionId }, { config, debug });
  }


  const hostZod = await resolveHostZod(pluginCtx);
  let tools;
  if (hostZod) {
    tools = {};
    for (const def of NATIVE_TOOLS) {
      tools[def.name] = {
        description: def.description,
        args: buildZodArgs(hostZod, def.parameters),
        async execute(args, execCtx = {}) {
          const res = await executeNativeTool(def.name, args, {
            cwd: execCtx.directory ?? baseCwd,
            hostSessionId: execCtx.sessionID ?? execCtx.sessionId ?? "default",
            signal: execCtx.abort,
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
      const args = String(input.arguments ?? "").trim();
      if (!["sync", "web", "confirm"].includes(name) && args) return finishControl(`EverOS: Usage: /everos:${name}`);
      const text = `/everos:${name}${args ? ` ${args}` : ""}`;
      const command = parseCommand(text);
      if (!command) return finishControl("EverOS: invalid command.");
      const result = await executeControl(command, input.sessionID, text);
      return finishControl(result.stop);
    },

    "chat.message": async (input = {}, output = {}) => {
      try {
        const config = loadConfig();
        const sessionId = input.sessionID ?? input.sessionId ?? "default";
        const text = extractText(output?.parts ?? output?.message?.parts ?? input?.parts ?? input?.content ?? "");
        if (!text) return;
        const mem = getCtx(sessionId);
        const cmd = parseCommand(text);
        if (cmd) {
          const res = await executeControl(cmd, input.sessionID ?? input.sessionId, text);
          return await finishControl(res.stop);
        }
        mem.msgSeq += 1;
        const msgNonce = input.messageID ?? output?.message?.id ?? `m${mem.msgSeq}`;
        mem.lastPrompt = text;
        mem.lastTurnId = msgNonce;
        mem.lastPromptSig = crypto.createHash("sha256").update(`${msgNonce}:${text}`).digest("hex").slice(0, 16);
        const detail = readStateDetail(config.dataDir, sessionId);
        if (detail.ok && detail.state.upload) {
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
        const config = loadConfig();
        const sessionId = input.sessionID ?? input.sessionId ?? "default";
        const mem = getCtx(sessionId);
        if (!Array.isArray(output.system)) output.system = [];

        if (!mem.noticed) {
          mem.noticed = true;
          const notice = await sessionNotice({ session_id: sessionId, cwd: baseCwd }, { config, debug, nativeOnly: true });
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
      const config = loadConfig();
      const sessionId = input.sessionID ?? input.sessionId ?? "default";
      const deny = checkToolAllowed(name, output?.args ?? input.args ?? {}, sessionId, config);
      if (deny) throw new Error(deny);
    },

    event: async ({ event } = {}) => {
      if (!event?.type) return;
      try {
        const config = loadConfig();
        const props = event.properties ?? {};
        const sessionId = props.sessionID ?? props.sessionId ?? props.info?.sessionID ?? props.info?.sessionId ?? props.info?.id ?? "default";

        if (event.type === "message.updated" && props.info?.role === "assistant") {
          const detail = readStateDetail(config.dataDir, sessionId);
          if (!detail.ok || !detail.state.upload) return;
          const text = extractText(props.parts ?? props.info?.content ?? "");
          if (text) {
            recordSessionMessage(sessionId, {
              role: "assistant",
              content: text,
              id: props.info.id,
              ts: parseTimestampMs(props.info?.time?.created) ?? Date.now(),
            });
          }
          return;
        }

        if (event.type === "session.idle") {
          if (!isConnected(config)) return;
          const detail = readStateDetail(config.dataDir, sessionId);
          if (!detail.ok || !detail.state.upload) return;
          const mem = getCtx(sessionId);
          if (clientApi?.session?.messages) {
            try { await loadHostHistory(sessionId); }
            catch (error) { debug(`capture history unavailable: ${error.message}`); return; }
          }
          const scan = await scanCompactions(sessionId);
          const turnId = scan.turnOrder.at(-1) ?? mem.lastTurnId;
          const guard = prepareCaptureGuard(config.dataDir, sessionId, config, {
            turnId,
            scan,
            transcriptPath: sessionId,
          });
          if (!guard.ok) return;
          const tagged = turnToTaggedMessages(scan, turnId, { userId: config.subject ?? "user", agentId: AGENT_NAME });
          const messages = tagged.map((row) => row.message);
          clearTurnBuffer(sessionId);
          if (!messages.length) return;
          const engine = createClient(config);
          const committed = await writeCapturedTurn(engine, {
            guard, scan, transcriptPath: sessionId,
            turnId, tagged,
            hostSessionId: sessionId,
            dataDir: config.dataDir,
            cwd: baseCwd,
            memory: config.memory,
            messages,
            signal: deadline(CAPTURE_DEADLINE_MS),
            debug,
            config,
            scheduleIdleTimer: true,
          });
          if (committed > 0 && config.memory !== "agent_memory") {
            await reportActivity(engine, {
              hostSessionId: sessionId,
              dataDir: config.dataDir,
              cwd: baseCwd,
              prompt: messages.find((m) => m.role === "user")?.content ?? mem.lastPrompt,
              signal: deadline(ACTIVITY_DEADLINE_MS),
              debug,
            });
          }
          mem.lastPrompt = "";
          return;
        }

        if (event.type === "session.compacted" || event.type === "session.deleted") {
          const detail = readStateDetail(config.dataDir, sessionId);
          const connKey = connectionKey(config);
          if (event.type === "session.compacted") {
            let cmp;
            if (clientApi?.session?.messages) {
              // The real event only carries sessionID. Resolve its persisted
              // summary row so event capture, sync, and restart use one ID/index.
              await loadHostHistory(sessionId);
              cmp = (await scanCompactions(sessionId)).compactions.at(-1);
              if (cmp && detail.ok && detail.state.hadOffGap) cmp = { ...cmp, summary: "" };
            } else {
              cmp = recordCompaction(sessionId, {
                id: props.id ?? props.compactionID,
                ts: parseTimestampMs(props.time ?? props.timestamp),
                summary: detail.ok && detail.state.hadOffGap ? "" : (props.summary ?? ""),
              });
            }
            if (cmp) {
              observeHostCompaction(config.dataDir, sessionId, cmp, { fileId: `mem:opencode:${sessionId}`, connKey });
              if (isConnected(config) && detail.ok && detail.state.upload) {
                const engine = createClient(config);
                const cmpMsg = {
                  message_id: cmp.id,
                  role: "compaction",
                  sender_id: "system",
                  content: detail.state.hadOffGap ? "" : redactInviteCodes(cmp.summary),
                  timestamp: cmp.ts,
                };
                await writeCapturedTurn(engine, {
                  guard: { state: detail.state, privacyGen: detail.state.privacyGen ?? 0, connKey },
                  scan: await scanCompactions(sessionId), transcriptPath: sessionId,
                  tagged: [{ message: cmpMsg, entryIndex: cmp.entryIndex, compactionId: cmp.id }],
                  hostSessionId: sessionId, dataDir: config.dataDir, cwd: baseCwd, memory: config.memory,
                  signal: deadline(FLUSH_DISPATCH_MS), debug,
                }).catch((error) => debug(`compaction capture failed: ${error.message}`));
              }
            }
          }
          if (isConnected(config) && detail.ok && detail.state.upload) {
            const engine = createClient(config);
            if (event.type === "session.deleted" && config.memory !== "agent_memory") {
              await endActivity(engine, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug });
            }
            await seal(engine, { hostSessionId: sessionId, dataDir: config.dataDir, memory: config.memory, signal: deadline(FLUSH_DISPATCH_MS), debug }).catch(() => {});
          }
          if (event.type === "session.compacted") {
            const mem = sessionState.get(sessionId);
            if (mem) mem.lastPrompt = "";
          }
          if (event.type === "session.deleted") {
            clearSessionBuffer(sessionId);
            sessionState.delete(sessionId);
            pruneState(config.dataDir);
          }
        }
      } catch (error) {
        debug(`event handler failed: ${error.message}`);
      }
    },
  };
};

export default EverosPlugin;
