import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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

function findSummariesDbs(raw) {
  const candidates = [];
  const seen = new Set();
  const addDb = (candidate) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    try {
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        candidates.push(candidate);
      }
    } catch { /* ignore unreadable path */ }
  };
  if (typeof raw?.appDataDir === "string" && raw.appDataDir.trim()) {
    addDb(path.join(raw.appDataDir.trim(), "conversation_summaries.db"));
  }
  const starts = [
    typeof raw?.transcriptPath === "string" ? path.dirname(raw.transcriptPath) : null,
    typeof raw?.transcript_path === "string" ? path.dirname(raw.transcript_path) : null,
    typeof raw?.artifactDirectoryPath === "string" ? raw.artifactDirectoryPath : null,
  ].filter(Boolean);
  for (const start of starts) {
    let dir = path.resolve(start);
    for (let depth = 0; depth < 6; depth += 1) {
      if (path.basename(dir) === "brain") {
        addDb(path.join(path.dirname(dir), "conversation_summaries.db"));
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  // SessionStart, PreInvocation, and PreToolUse often omit transcriptPath/appDataDir;
  // fall back to both the canonical CLI profile and default IDE profile under HOME.
  addDb(path.join(os.homedir(), ".gemini", "antigravity-cli", "conversation_summaries.db"));
  addDb(path.join(os.homedir(), ".gemini", "antigravity", "conversation_summaries.db"));
  return candidates;
}

const MAX_PARENT_DEPTH = 8;
const SQLITE_CLI_BUDGET_MS = 2000;
const PYTHON_SQLITE_SCRIPT = [
  "import pathlib, sqlite3, sys",
  "uri = pathlib.Path(sys.argv[1]).resolve().as_uri() + '?mode=ro'",
  "con = sqlite3.connect(uri, uri=True, timeout=0.2)",
  "try:",
  "  for row in con.execute(sys.argv[2]):",
  "    print('|'.join('' if v is None else str(v) for v in row))",
  "finally:",
  "  con.close()",
].join("\n");

function sqlHexText(value) {
  return `CAST(X'${Buffer.from(String(value), "utf8").toString("hex")}' AS TEXT)`;
}

function decodeHexText(hexStr) {
  if (!hexStr || !/^[0-9a-fA-F]+$/.test(hexStr) || hexStr.length % 2 !== 0) return "";
  return Buffer.from(hexStr, "hex").toString("utf8").trim();
}

function sqliteNullInit() {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

function openReadOnlySqlite(DatabaseSync, dbPath) {
  try {
    return new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
  } catch {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec("PRAGMA busy_timeout = 200;"); } catch { /* ignore */ }
    return db;
  }
}

function runSqliteCliQuery(dbPath, sql, deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS) {
  const remainingForSqlite = deadlineAt - Date.now();
  if (remainingForSqlite <= 0) {
    return { ok: false, out: "", reason: "query_error" };
  }
  try {
    const out = execFileSync(
      "sqlite3",
      ["-init", sqliteNullInit(), "-list", "-noheader", "-batch", "-readonly", "-cmd", ".timeout 200", dbPath, sql],
      {
        encoding: "utf8",
        timeout: remainingForSqlite,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return { ok: true, out, reason: null };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return { ok: false, out: "", reason: "query_error" };
    }
  }
  const pyBins = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  let sawQueryError = false;
  for (const bin of pyBins) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      return { ok: false, out: "", reason: "query_error" };
    }
    try {
      const out = execFileSync(bin, ["-c", PYTHON_SQLITE_SCRIPT, dbPath, sql], {
        encoding: "utf8",
        timeout: remaining,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return { ok: true, out, reason: null };
    } catch (error) {
      if (error?.code !== "ENOENT") {
        sawQueryError = true;
      }
    }
  }
  return { ok: false, out: "", reason: sawQueryError ? "query_error" : "sqlite_unavailable" };
}

function queryParentChainViaSqliteCli(dbPath, conversationId, deadlineAt) {
  const sql =
    `WITH RECURSIVE chain(depth, id, parent_id, visited) AS (`
    + `SELECT 0, conversation_id, COALESCE(parent_conversation_id, ''), ',' || conversation_id || ',' `
    + `FROM conversation_summaries WHERE conversation_id = ${sqlHexText(conversationId)} `
    + `UNION ALL `
    + `SELECT c.depth + 1, p.conversation_id, COALESCE(p.parent_conversation_id, ''), c.visited || p.conversation_id || ',' `
    + `FROM chain c JOIN conversation_summaries p ON p.conversation_id = c.parent_id `
    + `WHERE c.parent_id != '' AND c.depth < ${MAX_PARENT_DEPTH} AND instr(c.visited, ',' || p.conversation_id || ',') = 0`
    + `) SELECT 'R:' || c.depth || ':' || hex(c.parent_id) FROM chain c ORDER BY c.depth;`;
  const res = runSqliteCliQuery(dbPath, sql, deadlineAt);
  if (!res.ok) return { found: false, error: true, errorReason: res.reason, truncated: false, chain: [] };
  const lines = res.out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const rows = lines.filter((line) => line.startsWith("R:"));
  if (!rows.length) return { found: false, error: false, errorReason: null, truncated: false, chain: [] };
  const chain = [];
  const seen = new Set([conversationId]);
  let truncated = false;
  for (const line of rows) {
    const parts = line.split(":");
    const parentId = decodeHexText(parts[2] ?? "");
    if (!parentId || parentId === "unknown" || seen.has(parentId)) continue;
    if (chain.length < MAX_PARENT_DEPTH) {
      seen.add(parentId);
      chain.push(parentId);
    } else {
      truncated = true;
    }
  }
  return { found: true, error: false, errorReason: null, truncated, chain };
}

function queryParentChainInDb(dbPath, conversationId, deadlineAt) {
  if (!dbPath || !conversationId || conversationId === "unknown") {
    return { found: false, error: false, errorReason: null, truncated: false, chain: [] };
  }
  const { DatabaseSync } = process.getBuiltinModule?.("node:sqlite") ?? {};
  if (!DatabaseSync) return queryParentChainViaSqliteCli(dbPath, conversationId, deadlineAt);
  let db;
  try {
    db = openReadOnlySqlite(DatabaseSync, dbPath);
    const stmt = db.prepare(
      "SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
    );
    const first = stmt.get(conversationId);
    if (!first) return { found: false, error: false, errorReason: null, truncated: false, chain: [] };
    const chain = [];
    const seen = new Set([conversationId]);
    let cur = typeof first.parent_conversation_id === "string" ? first.parent_conversation_id.trim() : "";
    while (cur && cur !== "unknown" && !seen.has(cur) && chain.length < MAX_PARENT_DEPTH) {
      seen.add(cur);
      chain.push(cur);
      const next = stmt.get(cur);
      cur = typeof next?.parent_conversation_id === "string" ? next.parent_conversation_id.trim() : "";
    }
    const truncated = Boolean(cur && cur !== "unknown" && !seen.has(cur));
    return { found: true, error: false, errorReason: null, truncated, chain };
  } catch {
    return { found: false, error: true, errorReason: "query_error", truncated: false, chain: [] };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function inspectParentConversation(raw) {
  if (!raw || typeof raw !== "object") return { chain: null, unresolved: false, unresolvedParents: false, errorReason: null };
  const deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS;
  const directRaw = raw.parentConversationId ?? raw.parent_conversation_id ?? raw.parentSessionId ?? raw.parent_session_id;
  const direct = typeof directRaw === "string" && directRaw.trim() && directRaw.trim() !== "unknown"
    ? directRaw.trim()
    : null;
  if (direct) {
    const chain = [direct];
    const seen = new Set([raw.conversationId ?? raw.session_id ?? "", direct]);
    let hadError = false;
    let errorReason = null;
    for (const dbPath of findSummariesDbs(raw)) {
      const res = queryParentChainInDb(dbPath, direct, deadlineAt);
      if (res.found) {
        let truncated = Boolean(res.truncated);
        for (const anc of res.chain) {
          if (seen.has(anc)) continue;
          if (chain.length < MAX_PARENT_DEPTH) {
            seen.add(anc);
            chain.push(anc);
          } else {
            truncated = true;
          }
        }
        return { chain, unresolved: false, unresolvedParents: truncated, errorReason: null };
      }
      if (res.error) {
        hadError = true;
        errorReason = res.errorReason ?? errorReason;
      }
    }
    return { chain, unresolved: false, unresolvedParents: hadError, errorReason };
  }
  const sessionId = raw.conversationId ?? raw.session_id ?? "unknown";
  if (!sessionId || sessionId === "unknown") return { chain: null, unresolved: false, unresolvedParents: false, errorReason: null };
  let hadError = false;
  let errorReason = null;
  for (const dbPath of findSummariesDbs(raw)) {
    const res = queryParentChainInDb(dbPath, sessionId, deadlineAt);
    if (res.found) {
      return {
        chain: res.chain.length ? res.chain : null,
        unresolved: false,
        unresolvedParents: Boolean(res.truncated),
        errorReason: null,
      };
    }
    if (res.error) {
      hadError = true;
      errorReason = res.errorReason ?? errorReason;
    }
  }
  return { chain: null, unresolved: hadError, unresolvedParents: false, errorReason };
}

export function findParentChain(raw) {
  return inspectParentConversation(raw).chain;
}

export function findParentConversation(raw) {
  return findParentChain(raw)?.[0] ?? null;
}

export function isSubagentConversation(raw) {
  return Boolean(findParentConversation(raw));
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
  // guard enforces /everos:personal and scope isolation, and can inject everos_join cwd.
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
  const sessionId = raw.conversationId ?? raw.session_id ?? "unknown";
  const resolvedEvent = raw.hookEventName ?? eventName;
  const skipFollowUpRecall = resolvedEvent === "PreInvocation"
    && typeof raw.invocationNum === "number"
    && Number.isFinite(raw.invocationNum)
    && raw.invocationNum > 0;
  const isLifecycle = ["SessionStart", "PreInvocation", "Stop"].includes(resolvedEvent) && !skipFollowUpRecall;
  const parentInspection = isLifecycle && raw.primary !== false && !raw.parentConversationId && !raw.parent_conversation_id
    && !raw.agent_id && !raw.subagent_id && raw.isSubagent !== true && raw.is_subagent !== true
    ? inspectParentConversation(raw)
    : null;
  const parentFromDb = parentInspection?.chain?.[0] ?? null;
  return {
    ...raw,
    hook_event_name: resolvedEvent,
    session_id: sessionId,
    ...(raw.rootConversationId && raw.rootConversationId !== sessionId ? { primary: false } : {}),
    ...(parentFromDb ? { primary: false, parent_conversation_id: parentFromDb } : {}),
    ...(parentInspection?.unresolved ? { _identityUnresolved: true, _identityErrorReason: parentInspection.errorReason } : {}),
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
    config = loadConfig(process.env, { readOnly: true });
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
