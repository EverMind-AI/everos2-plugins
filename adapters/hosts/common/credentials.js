import { includesCredential } from "#everos/input-format";
export { includesCredential, includesCredentialFragment, redactInvitation, redactInviteCodes } from "#everos/input-format";

const JOIN_TOOL_TAIL = /^(?:mcp_everos_everos_|mcp_everos_)?everos_join$/i;

function isJoinToolName(name) {
  const raw = unwrapString(name);
  if (!raw) return false;
  const mcpServer = /^(?:mcp:)?mcp__(.+?)__.+$/i.exec(raw)?.[1];
  if (mcpServer && !/everos/i.test(mcpServer)) return false;
  const prefix = /^([^.:/]+)[.:/][^.:/]+$/.exec(raw)?.[1];
  if (prefix && !/^(?:everos|mcp)$/i.test(prefix) && !/everos/i.test(prefix)) return false;
  const tail = raw.split(/__|[.:/]/).at(-1) ?? "";
  return JOIN_TOOL_TAIL.test(tail);
}

export function isSetupMessage(message) {
  if (includesCredential(message)) return true;
  const isJoin = (call) => [call?.name, call?.function?.name, call?.tool].some(isJoinToolName);
  return [message?.tool_calls, message?.toolCalls, message?.content].some(
    list => Array.isArray(list) && list.some(isJoin),
  );
}

const MEMORY_CLEANUP_TOOL =
  /^(?:mcp_everos_everos_|mcp_everos_|everos_)?memory_(?:audit|purge|correct|correct_batch)$/i;
const MCP_DISPATCH_TOOL = /^(?:call_mcp_tool|use_mcp_tool|mcp_call|calldynamictool)$/i;
const CODE_RUNNER_TOOL = /^(?:exec|code_execution|js_repl|run_code)$/i;
const EVEROS_CLEANUP_IDENT =
  "(?:(?:mcp__(?:[\\w-]*everos[\\w-]*)__|mcp_everos_(?:everos_)?|everos_)?memory_(?:audit|purge|correct|correct_batch))";
const CODE_CLEANUP_REF = new RegExp(
  `\\btools\\s*(?:\\.\\s*${EVEROS_CLEANUP_IDENT}\\b|\\[\\s*['"]${EVEROS_CLEANUP_IDENT}['"]\\s*\\])`
  + `|\\b(?:mcp__(?:[\\w-]*everos[\\w-]*)__|mcp_everos_(?:everos_)?)memory_(?:audit|purge|correct|correct_batch)\\s*\\(`,
  "i",
);

function unwrapString(value) {
  if (typeof value !== "string") return "";
  let text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const decoded = JSON.parse(text);
      if (typeof decoded === "string") text = decoded.trim();
    } catch {
      // Keep raw string when not valid JSON-encoded text.
    }
  }
  return text;
}

export function isMemoryCleanupTool(name) {
  const raw = unwrapString(name);
  if (!raw) return false;
  const mcpServer = /^(?:mcp:)?mcp__(.+?)__.+$/i.exec(raw)?.[1];
  if (mcpServer && !/everos/i.test(mcpServer)) return false;
  const prefix = /^([^.:/]+)[.:/][^.:/]+$/.exec(raw)?.[1];
  if (prefix && !/^(?:everos|mcp)$/i.test(prefix) && !/everos/i.test(prefix)) return false;
  const tail = raw.split(/__|[.:/]/).at(-1) ?? "";
  return MEMORY_CLEANUP_TOOL.test(tail);
}

function isWrappedMemoryCleanupCall(call) {
  if (!call || typeof call !== "object") return false;
  const rawName = call.function?.name ?? call.name ?? call.tool;
  if (typeof rawName !== "string" || !rawName) return false;
  const tail = rawName.split(/__|[.:/]/).at(-1) ?? "";
  const rawArgs = call.function?.arguments ?? call.arguments ?? call.input ?? call.args ?? call.state?.input;
  if (MCP_DISPATCH_TOOL.test(tail)) {
    let parsed = rawArgs;
    if (typeof rawArgs === "string") {
      try {
        parsed = JSON.parse(rawArgs);
      } catch {
        parsed = null;
      }
    }
    if (parsed && typeof parsed === "object") {
      const rawServer = parsed.ServerName ?? parsed.server_name ?? parsed.namespace ?? parsed.server;
      const server = unwrapString(rawServer);
      if (server && !/everos/i.test(server)) return false;
      return [parsed.ToolName, parsed.toolName, parsed.tool_name, parsed.tool, parsed.name].some(isMemoryCleanupTool);
    }
    return false;
  }
  if (CODE_RUNNER_TOOL.test(tail)) {
    const text = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? "");
    return CODE_CLEANUP_REF.test(text);
  }
  return false;
}

export function hasMemoryCleanupCall(message) {
  if (!message || typeof message !== "object") return false;
  const matchesCall = (call) =>
    [call?.name, call?.function?.name, call?.tool].some(isMemoryCleanupTool)
    || isWrappedMemoryCleanupCall(call);
  return [message.tool_calls, message.toolCalls, message.content].some(
    (list) => Array.isArray(list) && list.some(matchesCall),
  );
}

/**
 * Drop any user-bounded turn that invokes a memory cleanup/audit/edit tool
 * (`memory_audit`, `memory_purge`, `memory_correct`, or legacy `memory_correct_batch`)
 * so deleted or audited text is never re-ingested through the cleanup chat,
 * while earlier and later turns in the same session remain intact.
 */
export function omitMemoryCleanupTurns(items, getMessage = (item) => item) {
  const out = [];
  let bucket = [];
  let dirty = false;
  const flush = () => {
    if (bucket.length && !dirty) out.push(...bucket);
    bucket = [];
    dirty = false;
  };
  for (const item of items) {
    const msg = getMessage(item);
    if (msg?.role === "user" && bucket.length) flush();
    if (hasMemoryCleanupCall(msg)) dirty = true;
    bucket.push(item);
  }
  flush();
  return out;
}
