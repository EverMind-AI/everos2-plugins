import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isConnected, loadConfig } from "./hooks/scripts/lib/config.js";
import { endActivity, reportActivity } from "./hooks/scripts/lib/activity.js";
import { parseCommand, runCommand } from "./hooks/scripts/lib/commands.js";
import { createClient, deadline } from "./hooks/scripts/lib/everos.js";
import { extractText, parseTimestampMs, toEverosTurnMessages } from "./hooks/scripts/lib/generic-turn.js";
import { sessionNotice } from "./hooks/scripts/lib/notice.js";
import { recall } from "./hooks/scripts/lib/recall.js";
import { seal, writeTurn } from "./hooks/scripts/lib/session.js";
import { pruneState, readState } from "./hooks/scripts/lib/state.js";
import { checkToolAllowed, isEverosToolName } from "./hooks/scripts/lib/tool-guard-core.js";
import { executeNativeTool, NATIVE_TOOLS } from "./hooks/scripts/lib/native-tools.js";
import {
  clearSessionBuffer,
  clearTurnBuffer,
  drainTurnMessages,
  recordHistoryMessages,
  recordSessionMessage,
} from "./hooks/scripts/lib/transcript.js";
import {
  ACTIVITY_DEADLINE_MS,
  AGENT_NAME,
  CAPTURE_DEADLINE_MS,
  FLUSH_DISPATCH_MS,
} from "./hooks/scripts/lib/constants.js";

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

function buildZodArgs(z, parameters) {
  const required = new Set(Array.isArray(parameters?.required) ? parameters.required : []);
  const props = parameters?.properties ?? {};
  const args = {};
  for (const [key, spec] of Object.entries(props)) {
    let field;
    if (spec.type === "integer") field = z.number().int();
    else if (spec.type === "number") field = z.number();
    else if (spec.type === "boolean") field = z.boolean();
    else field = z.string();
    if (!required.has(key)) field = field.optional();
    if (spec.description && typeof field.describe === "function") field = field.describe(spec.description);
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
 * - `tool.execute.before`: enforces `/everos:off` and `/everos:personal` tool guard
 * - `event`: captures completed turns on `session.idle`, seals on `session.compacted` / `session.deleted`
 * - `tool`: exposes `everos_join`, `everos_status`, `everos_memory_search`, `everos_project_context`
 *   using OpenCode's Zod `args` schema when `@opencode-ai/plugin` / `zod` is present in host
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
    entry = { noticed: false, lastPrompt: "", lastPromptSig: "", lastRecalledSig: "", pendingContext: [], turnSeq: 0, msgSeq: 0 };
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

  async function extractMessagesFromClient(sessionId, config, turnKey) {
    if (!clientApi?.session?.messages) return [];
    try {
      const res = await clientApi.session.messages({ path: { id: sessionId } });
      const items = Array.isArray(res?.data) ? res.data : (Array.isArray(res) ? res : []);
      if (!items.length) return [];
      const normalized = items.map((m) => ({
        role: m.info?.role ?? m.role ?? "user",
        content: m.parts ?? m.content ?? "",
        id: m.info?.id ?? m.id,
        ts: parseTimestampMs(m.info?.time?.created ?? m.ts),
      }));
      recordHistoryMessages(sessionId, normalized);
      // Take from last user message onward
      let start = normalized.length - 1;
      while (start > 0 && normalized[start].role !== "user") start--;
      return toEverosTurnMessages(normalized.slice(start), {
        userId: config.subject ?? "user",
        agentId: AGENT_NAME,
        turnKey,
      });
    } catch (error) {
      debug(`client.session.messages failed: ${error.message}`);
      return [];
    }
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
          if (!res.ok) throw new Error(res.text);
          return res.text;
        },
      };
    }
  }

  return {
    ...(tools ? { tool: tools } : {}),

    "chat.message": async (input = {}, output = {}) => {
      try {
        const config = loadConfig();
        const sessionId = input.sessionID ?? input.sessionId ?? "default";
        const text = extractText(output?.parts ?? output?.message?.parts ?? input?.parts ?? input?.content ?? "");
        if (!text) return;
        const mem = getCtx(sessionId);
        const cmd = parseCommand(text);
        if (cmd) {
          const res = await runCommand(
            cmd,
            { session_id: sessionId, cwd: baseCwd, prompt: text, transcript_path: sessionId },
            { config, debug },
          );
          if (res?.stop) mem.pendingContext.push(`[EverOS command result — tell the user verbatim and stop]\n${res.stop}`);
          if (res?.additionalContext) mem.pendingContext.push(res.additionalContext);
          return;
        }
        mem.msgSeq += 1;
        const msgNonce = input.messageID ?? output?.message?.id ?? `m${mem.msgSeq}`;
        mem.lastPrompt = text;
        mem.lastPromptSig = crypto.createHash("sha256").update(`${msgNonce}:${text}`).digest("hex").slice(0, 16);
        if (readState(config.dataDir, sessionId).upload) {
          recordSessionMessage(sessionId, {
            role: "user",
            content: text,
            id: input.messageID ?? output?.message?.id,
            ts: parseTimestampMs(output?.message?.time?.created) ?? Date.now(),
          });
        }
      } catch (error) {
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
            { session_id: sessionId, cwd: baseCwd, prompt: mem.lastPrompt, transcript_path: sessionId },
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
          if (!readState(config.dataDir, sessionId).upload) return;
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
          if (!readState(config.dataDir, sessionId).upload) return;
          const mem = getCtx(sessionId);
          mem.turnSeq += 1;
          const turnKey = `${sessionId}:t${mem.turnSeq}`;
          let messages = await extractMessagesFromClient(sessionId, config, turnKey);
          if (!messages.length) {
            messages = drainTurnMessages(sessionId, {
              userId: config.subject ?? "user",
              agentId: AGENT_NAME,
              turnKey,
            });
          } else {
            clearTurnBuffer(sessionId);
          }
          if (!messages.length) return;
          const engine = createClient(config);
          const committed = await writeTurn(engine, {
            hostSessionId: sessionId,
            dataDir: config.dataDir,
            cwd: baseCwd,
            messages,
            signal: deadline(CAPTURE_DEADLINE_MS),
            debug,
          });
          if (committed > 0) {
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
          if (isConnected(config) && readState(config.dataDir, sessionId).upload) {
            const engine = createClient(config);
            if (event.type === "session.deleted") {
              await endActivity(engine, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug });
            }
            await seal(engine, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug }).catch(() => {});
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
        debug(`event ${event.type} failed: ${error.message}`);
      }
    },
  };
};

export default EverosPlugin;
