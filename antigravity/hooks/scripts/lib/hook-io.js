import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";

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
  const toolCall = raw.toolCall && typeof raw.toolCall === "object" ? raw.toolCall : null;
  let toolName = toolCall?.name ?? raw.tool_name ?? "";
  let toolInput = toolCall?.args ?? raw.tool_input ?? {};
  // Antigravity invokes non-eager MCP tools via lazy `call_mcp_tool` with
  // `{ ServerName, ToolName, Arguments }` inside args. Unwrap so PreToolUse
  // guard enforces /everos:off and /everos:personal on lazy MCP calls too.
  if (toolName === "call_mcp_tool" && toolInput && typeof toolInput === "object") {
    const server = toolInput.ServerName ?? toolInput.serverName ?? toolInput.server_name ?? "";
    const inner = toolInput.ToolName ?? toolInput.toolName ?? toolInput.tool_name ?? "";
    if (server && inner) {
      toolName = `mcp_${server}_${inner}`;
      const rawArgs = toolInput.Arguments ?? toolInput.arguments ?? {};
      if (typeof rawArgs === "string") {
        try {
          toolInput = JSON.parse(rawArgs);
        } catch {
          toolInput = {};
        }
      } else if (rawArgs && typeof rawArgs === "object") {
        toolInput = rawArgs;
      } else {
        toolInput = {};
      }
    }
  }
  return {
    ...raw,
    hook_event_name: raw.hookEventName ?? eventName,
    session_id: raw.conversationId ?? raw.session_id ?? "unknown",
    cwd: raw.cwd ?? workspaces[0] ?? process.cwd(),
    prompt: raw.lastUserInput ?? raw.prompt ?? "",
    transcript_path: raw.transcriptPath ?? raw.transcript_path ?? null,
    tool_name: toolName,
    tool_input: toolInput,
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
    // Only emit an explicit decision when denying; omitting output defers to
    // Antigravity's normal approval policy instead of auto-approving unrelated MCP servers.
    payload = result?.deny ? { decision: "deny", reason: result.deny } : {};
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
