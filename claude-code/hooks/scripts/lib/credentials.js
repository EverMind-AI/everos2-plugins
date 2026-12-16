// No connection messages in recall, history, memory or forwarded tools.
// Bare legacy secrets are indistinguishable from hashes outside a join call.
export function includesCredential(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return /\/join\/[a-z2-7]{26}|#pair=[a-z-]+\.[a-f0-9]{64}|evr-inv-[a-z2-7]{16,}|evr-key-[a-z0-9_-]{24,}|evk_[a-z0-9_-]{8,}/i.test(text);
}

export function isSetupMessage(message) {
  if (includesCredential(message)) return true;
  const isJoin = (call) => [call?.name, call?.function?.name, call?.tool].includes("everos_join");
  return [message?.tool_calls, message?.toolCalls, message?.content].some(
    list => Array.isArray(list) && list.some(isJoin),
  );
}

const MEMORY_CLEANUP_TOOL = /^(?:everos_)?memory_(?:audit|purge|correct|correct_batch)$/i;
const MCP_DISPATCH_TOOL = /^(?:call_mcp_tool|use_mcp_tool|mcp_call)$/i;
const CODE_RUNNER_TOOL = /^(?:exec|code_execution|js_repl|run_code)$/i;
const CODE_CLEANUP_REF =
  /\b(?:tools\s*(?:\.\s*|\[\s*['"])|mcp__[\w-]+__)(?:[\w-]+__)?(?:everos_)?memory_(?:audit|purge|correct|correct_batch)\b/i;

export function isMemoryCleanupTool(name) {
  if (typeof name !== "string" || !name) return false;
  const tail = name.split(/__|[.:/]/).at(-1) ?? "";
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
      return [parsed.ToolName, parsed.tool_name, parsed.tool, parsed.name].some(isMemoryCleanupTool);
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
 * (`memory_audit`, `memory_purge`, `memory_correct`, `memory_correct_batch`)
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
