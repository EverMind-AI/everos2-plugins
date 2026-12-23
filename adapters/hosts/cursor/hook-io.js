import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "#everos/configuration";

const STDIN_TIMEOUT_MS = 2000;

function readStdin() {
  return new Promise((resolve) => {
    let raw = "";
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(raw); } };
    const timer = setTimeout(finish, STDIN_TIMEOUT_MS);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => { clearTimeout(timer); finish(); });
    process.stdin.on("error", () => { clearTimeout(timer); finish(); });
  });
}

function debugLog(config, eventName, message) {
  if (!config?.debug) return;
  try {
    const file = path.join(config.dataDir, "debug.log");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${new Date().toISOString()} [${eventName}] ${message}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch { /* diagnostics must never break a hook */ }
}

/** Normalize Cursor's snake_case hook stdin payload onto EverOS's internal hook input shape. */
function normalizeCursorInput(raw, eventName) {
  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [];
  const rawCwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null;
  const rootCwd = roots.find((p) => typeof p === "string" && p.trim())?.trim() ?? null;
  const explicitCwd = rawCwd ?? rootCwd;
  const serverName = raw.mcp_server_name ?? raw.server_name ?? raw.mcp_server ?? "";
  const rawTool = String(raw.tool_name ?? raw.tool ?? "");
  const cleanTool = rawTool.replace(/^MCP:/i, "");
  let toolName = rawTool;
  if (serverName && cleanTool && /everos/i.test(serverName)) {
    toolName = /^mcp[_:]/i.test(cleanTool) || /^everos_/i.test(cleanTool)
      ? cleanTool
      : `mcp_everos_${cleanTool}`;
  } else if (!serverName && /^MCP:everos_/i.test(rawTool)) {
    toolName = cleanTool;
  }
  let toolInput = raw.tool_input ?? raw.arguments ?? {};
  let toolInputParseOk = true;
  if (typeof toolInput === "string") {
    try {
      const parsed = JSON.parse(toolInput);
      toolInput = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      toolInput = {};
      toolInputParseOk = false;
    }
  } else if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    toolInput = {};
  }
  const hookEvent = raw.hook_event_name ?? eventName;
  const isSubagentEvent = hookEvent === "subagentStart" || hookEvent === "subagentStop";
  return {
    ...raw,
    hook_event_name: hookEvent,
    ...(isSubagentEvent ? { primary: false } : {}),
    session_id: raw.conversation_id ?? raw.session_id ?? raw.generation_id ?? "unknown",
    cwd: explicitCwd ?? process.cwd(),
    explicit_cwd: explicitCwd,
    prompt: raw.prompt ?? raw.text ?? "",
    transcript_path: raw.transcript_path ?? null,
    tool_name: toolName,
    tool_input: toolInput,
    _toolInputParseOk: toolInputParseOk,
  };
}

/**
 * Cursor fail-open hook runner: translates shared EverOS hook outputs
 * (`additionalContext`, `systemMessage`, `stop`, `deny`) into Cursor's
 * documented stdout JSON contract (`additional_context`, `continue`,
 * `user_message`, `agent_message`, `permission`).
 */
export async function runHook(eventName, handler) {
  process.on("uncaughtException", (error) => {
    process.stderr.write(`[everos:cursor:${eventName}] ${error?.stack ?? error}\n`);
    process.exit(0);
  });
  process.on("unhandledRejection", (error) => {
    process.stderr.write(`[everos:cursor:${eventName}] ${error?.stack ?? error}\n`);
    process.exit(0);
  });

  let config;
  try {
    config = loadConfig(process.env, { readOnly: true });
  } catch (error) {
    process.stderr.write(`[everos:cursor:${eventName}] config failed: ${error?.message ?? error}\n`);
    process.exit(0);
  }

  let rawInput = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) rawInput = JSON.parse(raw);
  } catch (error) {
    debugLog(config, eventName, `bad stdin: ${error?.message ?? error}`);
    process.exit(0);
  }

  const input = normalizeCursorInput(rawInput, eventName);
  let result;
  try {
    result = await handler(input, { config, debug: (message) => debugLog(config, eventName, message) });
  } catch (error) {
    process.stderr.write(`[everos:cursor:${eventName}] ${error?.message ?? error}\n`);
    debugLog(config, eventName, `handler threw: ${error?.stack ?? error}`);
    process.exit(0);
  }

  const actualEvent = input.hook_event_name || eventName;
  const payload = {};
  if (actualEvent === "preToolUse" || actualEvent === "beforeMCPExecution") {
    // Only emit an explicit decision when denying or rewriting everos_join on preToolUse;
    // omitting output defers to Cursor's native permission prompt instead of auto-approving.
    if (result?.deny) {
      payload.permission = "deny";
      payload.user_message = result.deny;
      payload.agent_message = result.deny;
    } else if (
      actualEvent === "preToolUse" &&
      input._toolInputParseOk &&
      result?.updatedInput &&
      typeof result.updatedInput === "object" &&
      !Array.isArray(result.updatedInput)
    ) {
      payload.permission = "allow";
      payload.updated_input = result.updatedInput;
    }
  } else if (result?.stop) {
    payload.continue = false;
    payload.user_message = result.stop;
  } else {
    const chunks = [result?.systemMessage, result?.additionalContext].filter(Boolean);
    if (chunks.length) {
      payload.continue = true;
      payload.additional_context = chunks.join("\n\n");
    }
  }
  if (Object.keys(payload).length) process.stdout.write(JSON.stringify(payload));
  process.exitCode = 0;
}
