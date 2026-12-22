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

/** Normalize Antigravity's camelCase protojson hook input onto EverOS's internal shape. */
function normalizeAgyInput(raw, eventName) {
  const workspaces = Array.isArray(raw.workspacePaths) ? raw.workspacePaths : [];
  const rawCwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null;
  const workspaceCwd = workspaces.find((p) => typeof p === "string" && p.trim())?.trim() ?? null;
  const explicitCwd = rawCwd ?? workspaceCwd;
  const toolCall = raw.toolCall && typeof raw.toolCall === "object" ? raw.toolCall : null;
  let toolName = toolCall?.name ?? raw.tool_name ?? "";
  let toolInput = toolCall?.args ?? raw.tool_input ?? {};
  let callMcpTool = null;
  // Antigravity invokes non-eager MCP tools via lazy `call_mcp_tool` with
  // `{ ServerName, ToolName, Arguments }` inside args. Unwrap so PreToolUse
  // guard enforces /everos:off and /everos:personal and can inject everos_join cwd.
  if (toolName === "call_mcp_tool" && toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)) {
    const server = toolInput.ServerName ?? toolInput.serverName ?? toolInput.server_name ?? "";
    const inner = toolInput.ToolName ?? toolInput.toolName ?? toolInput.tool_name ?? "";
    if (server && inner) {
      toolName = `${server}/${inner}`;
      const argsKey = "Arguments" in toolInput ? "Arguments" : ("arguments" in toolInput ? "arguments" : "Arguments");
      const rawArgs = toolInput[argsKey];
      const wasString = typeof rawArgs === "string";
      let parseOk = true;
      if (wasString) {
        try {
          const parsed = JSON.parse(rawArgs);
          toolInput = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
        } catch {
          toolInput = {};
          parseOk = false;
        }
      } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
        toolInput = rawArgs;
      } else {
        toolInput = {};
      }
      callMcpTool = { argsKey, wasString, parseOk };
    }
  }
  return {
    ...raw,
    hook_event_name: raw.hookEventName ?? eventName,
    session_id: raw.conversationId ?? raw.session_id ?? "unknown",
    cwd: explicitCwd ?? process.cwd(),
    explicit_cwd: explicitCwd,
    prompt: raw.lastUserInput ?? raw.prompt ?? "",
    transcript_path: raw.transcriptPath ?? raw.transcript_path ?? null,
    tool_name: toolName,
    tool_input: toolInput,
    _callMcpTool: callMcpTool,
  };
}

/**
 * Antigravity fail-open hook runner: translates shared EverOS outputs into
 * Antigravity's camelCase stdout JSON contract (`injectSteps`, `decision`,
 * `terminationBehavior`).
 */
export async function runHook(eventName, handler) {
  process.on("uncaughtException", (error) => {
    process.stderr.write(`[everos:antigravity:${eventName}] ${error?.stack ?? error}\n`);
    process.exit(0);
  });
  process.on("unhandledRejection", (error) => {
    process.stderr.write(`[everos:antigravity:${eventName}] ${error?.stack ?? error}\n`);
    process.exit(0);
  });

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    process.stderr.write(`[everos:antigravity:${eventName}] config failed: ${error?.message ?? error}\n`);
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

  const input = normalizeAgyInput(rawInput, eventName);
  let result;
  try {
    result = await handler(input, { config, debug: (message) => debugLog(config, eventName, message) });
  } catch (error) {
    process.stderr.write(`[everos:antigravity:${eventName}] ${error?.message ?? error}\n`);
    debugLog(config, eventName, `handler threw: ${error?.stack ?? error}`);
    process.exit(0);
  }

  let payload = {};
  if (eventName === "PreToolUse") {
    // Only emit an explicit decision when denying or rewriting everos_join;
    // omitting output defers to Antigravity's normal approval policy.
    if (result?.deny) {
      payload = { decision: "deny", reason: result.deny };
    } else if (
      result?.updatedInput &&
      typeof result.updatedInput === "object" &&
      !Array.isArray(result.updatedInput) &&
      (!input._callMcpTool || input._callMcpTool.parseOk)
    ) {
      const overwrite = input._callMcpTool
        ? {
            [input._callMcpTool.argsKey]: input._callMcpTool.wasString
              ? JSON.stringify(result.updatedInput)
              : result.updatedInput,
          }
        : result.updatedInput;
      payload = { decision: "allow", overwrite };
    }
  } else if (eventName === "Stop") {
    payload = { decision: "allow" };
  } else if (result?.stop) {
    payload = {
      injectSteps: [{ errorMessage: { userMessage: result.stop } }],
      terminationBehavior: "terminate",
    };
  } else {
    const chunks = [result?.systemMessage, result?.additionalContext].filter(Boolean);
    if (chunks.length) {
      payload = {
        injectSteps: [{ systemMessage: { systemMessage: chunks.join("\n\n") } }],
      };
    }
  }
  if (Object.keys(payload).length) process.stdout.write(JSON.stringify(payload));
  process.exitCode = 0;
}
