import { PROJECT_TOOLS, runWorkspaceTool } from "./workspace.js";
import { joinInstructions } from "./connection.js";
import { includesCredential } from "./credentials.js";
import { resolveAnchors } from "./anchors.js";
import { isConnected, loadConfig } from "./config.js";
import { statusLine } from "./commands.js";
import { COMMAND_PREFIX } from "./constants.js";
import { redeemInvite } from "./join.js";
import { engineSessionIdFor, readStateDetail } from "./state.js";
import { projectToolInput } from "./project-tools.js";
import { checkToolAllowed } from "./tool-guard-core.js";

const MCP_CALL_TIMEOUT_MS = 30_000;

function setupHint() {
  const config = loadConfig();
  return isConnected(config) ? "" : ` ${joinInstructions(config)}`;
}

export const NATIVE_TOOLS = [
  ...PROJECT_TOOLS.map(({ name, description, inputSchema }) => ({
    name, description, label: name === "everos_project_init" ? "EverOS Project Init" : "EverOS Connector",
    parameters: inputSchema,
  })),
  {
    name: "everos_join",
    label: "EverOS Join",
    description:
      "Join with a 26-character Cloud team code, the full original Cloud team/project invitation URL or legacy invite code (evr-inv-...). For a new Cloud connection use code cloud. Show the private authorization link and matching number only to the user. " +
      "The plugin saves credentials locally after verification. The secret key is never returned. Reply briefly in the user's language. Include any required setup step first. If the result offers a history preview, give one example and stop. Never start an import on join." +
      setupHint(),
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "Cloud team code, full original Cloud invitation URL, cloud, invite code (evr-inv-...) or full invitation message." },
        name: { type: "string", description: "Optional display name (defaults to git config user.name)." },
        email: { type: "string", description: "Optional email address (defaults to git config user.email)." },
      },
      required: ["code"],
    },
  },
  {
    name: "everos_status",
    label: "EverOS Status",
    description: "Show whether EverOS is connected and where this session's memory is routed (project or personal, upload on/off).",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "everos_memory_search",
    label: "EverOS Memory Search",
    description:
      "Search personal memories (omit project_id) or personal plus team project memories, knowledge items, documents, and decisions (pass project_id='current' or a project ID, or '*' for all readable projects).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural-language search query." },
        top_k: { type: "integer", description: "Maximum number of results to return (default 8)." },
        project_id: {
          type: "string",
          description:
            "Omit for personal memories only; pass 'current' or a project ID for personal plus that project's team knowledge and group chats; pass '*' for all readable projects.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "everos_project_context",
    label: "EverOS Project Context",
    description: "Read the current project's team rules, open tasks, and shared knowledge pages from EverOS.",
    parameters: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Optional project ID (defaults to the current git workspace's project)." },
      },
    },
  },
  {
    name: "everos_read",
    label: "EverOS Read",
    description:
      "Open a handoff (task:<id_or_title>), project wiki page (wiki:<path>), entity bundle (entity:<name>), source document (source:<id>), or cited chunk (chunk:<id>) from EverOS.",
    parameters: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Typed reference, e.g. wiki:index.md, wiki:decisions.md, entity:billing, source:<id>, or chunk:<id>.",
        },
        project_id: { type: "string", description: "Optional project ID (defaults to the current git workspace's project)." },
      },
      required: ["ref"],
    },
  },
];

let rpcSeq = 1;

export async function callEngineMcp(config, cwd, toolName, args, signal) {
  if (includesCredential(args)) return { ok: false, text: "EverOS: remove credentials from the tool input." };
  if (!isConnected(config)) {
    return { ok: false, text: "EverOS is not connected yet. Call everos_join with your invite code (evr-inv-...) first." };
  }
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${config.key}`,
  };
  if (cwd) {
    const anchors = resolveAnchors(cwd).map(encodeURIComponent).join(",");
    if (anchors) headers["x-everos-anchors"] = anchors;
  }
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: rpcSeq++,
    method: "tools/call",
    params: { name: toolName, arguments: args ?? {} },
  });
  let res;
  try {
    res = await fetch(`${config.url}/mcp`, {
      method: "POST",
      headers,
      body,
      signal: signal ?? AbortSignal.timeout(MCP_CALL_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error?.cause?.code ?? error?.message ?? String(error);
    return { ok: false, text: `EverOS: cannot reach ${config.url} (${reason}).` };
  }
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = payload?.error?.message ?? `HTTP ${res.status}`;
    return { ok: false, text: `EverOS: ${msg}` };
  }
  if (payload?.error) {
    return { ok: false, text: `EverOS: ${payload.error.message ?? JSON.stringify(payload.error)}` };
  }
  const result = payload?.result ?? {};
  const blocks = Array.isArray(result.content) ? result.content : [];
  const text = blocks.map((b) => (typeof b?.text === "string" ? b.text : JSON.stringify(b))).join("\n").trim()
    || JSON.stringify(result);
  return { ok: !result.isError, text };
}

export async function executeNativeTool(toolName, args, { cwd, hostSessionId, config: providedConfig, signal, env = process.env } = {}) {
  const config = providedConfig ?? loadConfig(env);
  const denied = checkToolAllowed(toolName, args, hostSessionId, config);
  if (denied) return { ok: false, text: denied };

  if (toolName === "everos_join") {
    // Never let a model-supplied tool argument overwrite a different saved engine URL.
    const res = await redeemInvite({
      rawCode: args?.code ?? "",
      name: args?.name ?? null,
      email: args?.email ?? null,
      force: false,
      config,
      cwd: cwd ?? process.cwd(),
      env,
      signal,
    });
    return { ok: res.ok, text: res.message };
  }

  if (PROJECT_TOOLS.some(t => t.name === toolName)) {
    const scope = projectToolInput(toolName, args, hostSessionId, config);
    if (scope.deny) return { ok: false, text: scope.deny };
    return runWorkspaceTool(toolName, args, { config, cwd, signal, env });
  }

  if (toolName === "everos_status") {
    const detail = readStateDetail(config.dataDir, hostSessionId || "unknown");
    const live = await runWorkspaceTool(toolName, {}, { config, signal, env });
    const conn = live.text;
    if (!detail.ok) {
      return {
        ok: true,
        text: `${conn}\nEverOS: session state is unreadable; uploading and memory tools are paused for safety. Run ${COMMAND_PREFIX}off or ${COMMAND_PREFIX}on to reset.`,
      };
    }
    return { ok: true, text: `${conn}\n${statusLine(detail.state, config)}` };
  }

  function scoped(name, input) {
    const scope = projectToolInput(name, input, hostSessionId, config);
    if (scope.deny) return { ok: false, text: scope.deny };
    return callEngineMcp(config, cwd, name, scope.updatedInput ?? input, signal);
  }

  if (toolName === "everos_memory_search") {
    const detail = readStateDetail(config.dataDir, hostSessionId || "unknown");
    if (!detail.ok || !detail.state.upload) {
      return { ok: false, text: "EverOS: memory search is paused for this session." };
    }
    const state = detail.state;
    const projectId = args?.project_id;
    const canSendSession = hostSessionId && (state.destination !== "personal" || state.personalConfirmed === true);
    const mcpArgs = {
      query: String(args?.query ?? ""),
      ...(args?.top_k ? { top_k: args.top_k } : {}),
      ...(projectId ? { project_id: projectId } : {}),
      ...(canSendSession ? { caller_session_id: engineSessionIdFor(config.dataDir, hostSessionId) } : {}),
    };
    return scoped("memory_search", mcpArgs);
  }

  if (toolName === "everos_project_context") {
    const mcpArgs = {
      ...(args?.project_id ? { project_id: args.project_id } : {}),
      ...(hostSessionId ? { session: engineSessionIdFor(config.dataDir, hostSessionId) } : {}),
    };
    return scoped("navigation", mcpArgs);
  }

  if (toolName === "everos_read") {
    const mcpArgs = {
      ref: String(args?.ref ?? ""),
      ...(args?.project_id ? { project_id: args.project_id } : {}),
    };
    return scoped("read", mcpArgs);
  }

  return scoped(toolName, args);
}
