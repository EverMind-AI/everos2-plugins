// QwenWork Flash Desktop writes empty tool_use placeholders to its hook log.
// Resolve a step only by its native part ID and the initiating prompt ID.
import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join as profilePath, dirname } from "node:path";
import { hasMemoryCleanupCall, isSetupMessage } from "#everos/credentials";
import { parseCommand, setupRequest } from "../../../core/tools/command-input.js";
import { toolCall, toolOutput } from "../desktop/tool-events.js";

const MAX_HOOK_SCAN_FILES = 512;
const HOOK_SCAN_TIME_BUDGET_MS = 400;
const MAX_ANCESTOR_DEPTH = 8;
const MAX_HOOK_HEAD_BYTES = 4 * 1024 * 1024;
const SQLITE_BATCH_SIZE = 200;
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

export function flashFile(root = profilePath(homedir(), ".qwenworkcn")) {
  return profilePath(root, ".harness/flash-cli/qwenwork/qwenwork.db");
}

export function openFlash(file) {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const { DatabaseSync } = process.getBuiltinModule?.("node:sqlite") ?? {};
  if (!DatabaseSync) throw new Error("QwenWork history requires Node.js SQLite support.");
  try {
    return new DatabaseSync(file, { readOnly: true, timeout: 200 });
  } catch {
    const db = new DatabaseSync(file, { readOnly: true });
    try { db.exec("PRAGMA busy_timeout = 200;"); } catch { /* ignore */ }
    return db;
  }
}

export function promptText(text) {
  if (typeof text !== "string") return "";
  const clean = text.replace(/<(host_context|system-reminder|workspace_context|context_checkpoint)\b[^>]*>[\s\S]*?<\/\1>/gi, "").trim();
  return /<\/?(?:host_context|system-reminder|workspace_context|context_checkpoint|recent_conversation)\b/i.test(clean) ? "" : clean;
}

function visibleText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(b => b?.type === "text" && !b.synthetic && !b.ignored && typeof b.text === "string").map(b => b.text).join("\n");
}

function loadTools(db, prompt, entry) {
  if (!db || typeof entry.message?.id !== "string" || typeof prompt.promptId !== "string" || !prompt.sessionId ||
      prompt.sessionId !== entry.sessionId) return [];
  const parts = db.prepare(`
    SELECT t.data FROM part f
    JOIN message m ON m.id=f.message_id AND m.session_id=f.session_id
    JOIN message u ON u.id=? AND u.session_id=m.session_id
    JOIN session s ON s.id=m.session_id
    JOIN part t ON t.message_id=m.id AND t.session_id=m.session_id
    WHERE f.id=? AND json_extract(f.data,'$.type')='step-finish'
      AND json_extract(m.data,'$.role')='assistant' AND json_extract(m.data,'$.parentID')=u.id
      AND json_extract(u.data,'$.role')='user' AND COALESCE(s.parent_id,'')='' AND s.revert IS NULL
      AND json_extract(t.data,'$.type')='tool'
    ORDER BY t.time_created,t.id
  `).all(prompt.promptId, entry.message.id);
  return parts.map(part => JSON.parse(part.data));
}

function captureFlashTool(part) {
  const { callID, state, tool } = part;
  if (!state || !["completed", "error"].includes(state.status)) return null;
  const input = state.input;
  const wrapped = tool === "qw-builtin_qwenwork_mcp_tool_call";
  const name = wrapped ? input?.toolName : tool;
  const call = toolCall({ callId: callID, name, arguments: wrapped ? input?.arguments : input });
  if (!call || call.privateTurn) return call;
  // Built-in memory and tool discovery can expose other conversations.
  if (/^qw-builtin_(?:memory_|qwenwork_mcp_tool_|mcp__qw__)/i.test(name) ||
      /\bhistory\.mjs\b/.test(call.arguments)) {
    call.arguments = '{"omitted":true}';
    call.omitResult = true;
  }
  const content = toolOutput({ output: state.status === "error" ? state.error : state.output, status: state.status }, call);
  return { call, content };
}

function sqlHexText(value) {
  return `CAST(X'${Buffer.from(String(value), "utf8").toString("hex")}' AS TEXT)`;
}

function sqliteNullInit() {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

function scanHookFirstUserRow(file, expectedSessionId = null, maxBytes = MAX_HOOK_HEAD_BYTES) {
  if (!file || typeof file !== "string") return { promptId: null, sessionId: null, truncated: false };
  let fd;
  try {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0) return { promptId: null, sessionId: null, truncated: false };
    fd = openSync(file, "r");
    const chunk = Buffer.allocUnsafe(65536);
    const pieces = [];
    let total = 0;
    let sawLine = false;
    let parsedAny = false;
    const targetSession = typeof expectedSessionId === "string" && expectedSessionId.trim()
      ? expectedSessionId.trim()
      : null;

    const inspectLine = (lineStr) => {
      const trimmed = lineStr.replace(/^\uFEFF/, "").trim();
      if (!trimmed) return null;
      sawLine = true;
      let row;
      try { row = JSON.parse(trimmed); } catch { return null; }
      if (!row || typeof row !== "object") return null;
      parsedAny = true;
      const rowSid = typeof row.sessionId === "string" && row.sessionId.trim() ? row.sessionId.trim() : null;
      if (targetSession) {
        if (!rowSid) return null;
        if (rowSid !== targetSession) return { mismatch: true };
      }
      if (row.type === "user" && typeof row.promptId === "string" && row.promptId.trim()) {
        return { promptId: row.promptId.trim(), sessionId: rowSid };
      }
      return null;
    };

    while (total < maxBytes) {
      const toRead = Math.min(chunk.length, maxBytes - total);
      const bytesRead = readSync(fd, chunk, 0, toRead, total);
      if (bytesRead <= 0) break;
      const slice = Buffer.from(chunk.subarray(0, bytesRead));
      total += bytesRead;
      let start = 0;
      while (start < slice.length) {
        const nl = slice.indexOf(0x0a, start);
        if (nl < 0) {
          pieces.push(slice.subarray(start));
          break;
        }
        pieces.push(slice.subarray(start, nl));
        const res = inspectLine(Buffer.concat(pieces).toString("utf8"));
        pieces.length = 0;
        if (res?.mismatch) return { promptId: null, sessionId: null, truncated: false };
        if (res?.promptId) return { promptId: res.promptId, sessionId: res.sessionId, truncated: false };
        start = nl + 1;
      }
    }
    const hitCap = total >= maxBytes && st.size > total;
    if (pieces.length && !hitCap) {
      const res = inspectLine(Buffer.concat(pieces).toString("utf8"));
      if (res?.mismatch) return { promptId: null, sessionId: null, truncated: false };
      if (res?.promptId) return { promptId: res.promptId, sessionId: res.sessionId, truncated: false };
    }
    return { promptId: null, sessionId: null, truncated: Boolean(hitCap || (sawLine && !parsedAny)) };
  } catch {
    return { promptId: null, sessionId: null, truncated: true };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function scanHookPromptsForWanted(file, wanted, found, maxBytes = MAX_HOOK_HEAD_BYTES) {
  if (!file || typeof file !== "string") return { truncated: false };
  let fd;
  try {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0) return { truncated: false };
    fd = openSync(file, "r");
    const chunk = Buffer.allocUnsafe(65536);
    const pieces = [];
    let total = 0;
    let sawLine = false;
    let parsedAny = false;

    const inspectLine = (lineStr) => {
      const trimmed = lineStr.replace(/^\uFEFF/, "").trim();
      if (!trimmed) return;
      sawLine = true;
      let row;
      try { row = JSON.parse(trimmed); } catch { return; }
      if (!row || typeof row !== "object") return;
      parsedAny = true;
      if (row.type !== "user") return;
      const pid = typeof row.promptId === "string" && row.promptId.trim() ? row.promptId.trim() : null;
      const rowSid = typeof row.sessionId === "string" && row.sessionId.trim() ? row.sessionId.trim() : null;
      if (pid && rowSid && wanted.has(pid) && !found.has(pid)) {
        found.set(pid, rowSid);
      }
    };

    while (total < maxBytes && found.size < wanted.size) {
      const toRead = Math.min(chunk.length, maxBytes - total);
      const bytesRead = readSync(fd, chunk, 0, toRead, total);
      if (bytesRead <= 0) break;
      const slice = Buffer.from(chunk.subarray(0, bytesRead));
      total += bytesRead;
      let start = 0;
      while (start < slice.length && found.size < wanted.size) {
        const nl = slice.indexOf(0x0a, start);
        if (nl < 0) {
          pieces.push(slice.subarray(start));
          break;
        }
        pieces.push(slice.subarray(start, nl));
        inspectLine(Buffer.concat(pieces).toString("utf8"));
        pieces.length = 0;
        start = nl + 1;
      }
    }
    const hitCap = total >= maxBytes && st.size > total && found.size < wanted.size;
    if (pieces.length && !hitCap && found.size < wanted.size) {
      inspectLine(Buffer.concat(pieces).toString("utf8"));
    }
    return { truncated: Boolean(hitCap || (sawLine && !parsedAny)) };
  } catch {
    return { truncated: true };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function hookPromptIdForSession(
  file,
  sessionId,
  { failClosedOnCap = false, deadlineAt = Date.now() + HOOK_SCAN_TIME_BUDGET_MS } = {},
) {
  let directTruncated = false;
  if (file) {
    const fromFile = scanHookFirstUserRow(file, sessionId);
    if (fromFile.promptId) return { promptId: fromFile.promptId, truncated: false };
    if (fromFile.truncated) directTruncated = true;
  }
  if (typeof sessionId !== "string" || !sessionId.trim()) return { promptId: null, truncated: directTruncated };
  const hookDir = profilePath(homedir(), ".qwenworkcn/logs/hooks");
  try {
    if (!lstatSync(hookDir, { throwIfNoEntry: false })?.isDirectory()) return { promptId: null, truncated: directTruncated };
    const direct = profilePath(hookDir, `${sessionId}.jsonl`);
    if (dirname(direct) === hookDir) {
      const hit = scanHookFirstUserRow(direct, sessionId);
      if (hit.promptId) return { promptId: hit.promptId, truncated: false };
      if (hit.truncated) directTruncated = true;
    }
    const scanDeadline = Math.min(deadlineAt, Date.now() + HOOK_SCAN_TIME_BUDGET_MS);
    const candidates = [];
    let enumTruncated = false;
    for (const entry of readdirSync(hookDir, { withFileTypes: true })) {
      if (Date.now() > scanDeadline) {
        enumTruncated = true;
        break;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const candidate = profilePath(hookDir, entry.name);
      if (candidate === direct) continue;
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (st?.isFile()) candidates.push({ candidate, mtimeMs: st.mtimeMs });
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const limit = Math.min(candidates.length, MAX_HOOK_SCAN_FILES);
    let timedOut = enumTruncated;
    let sawTruncated = false;
    for (let i = 0; i < limit; i += 1) {
      if (Date.now() > scanDeadline) {
        timedOut = true;
        break;
      }
      const hit = scanHookFirstUserRow(candidates[i].candidate, sessionId);
      if (hit.promptId) return { promptId: hit.promptId, truncated: false };
      if (hit.truncated) sawTruncated = true;
    }
    const capped = Boolean(timedOut || sawTruncated || candidates.length > MAX_HOOK_SCAN_FILES);
    // Forward primary lookup never fails closed merely because unrelated old logs
    // exist; known-subagent directParent alias lookups opt into failClosedOnCap.
    return { promptId: null, truncated: Boolean(directTruncated || (failClosedOnCap && capped)) };
  } catch {
    return { promptId: null, truncated: true };
  }
}

function hookSessionIdsForPrompts(promptIds, deadlineAt = Date.now() + HOOK_SCAN_TIME_BUDGET_MS) {
  const wanted = new Set(promptIds.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()));
  const found = new Map();
  if (!wanted.size) return { found, truncated: false };
  const hookDir = profilePath(homedir(), ".qwenworkcn/logs/hooks");
  try {
    if (!lstatSync(hookDir, { throwIfNoEntry: false })?.isDirectory()) return { found, truncated: false };
    const scanDeadline = Math.min(deadlineAt, Date.now() + HOOK_SCAN_TIME_BUDGET_MS);
    const candidates = [];
    let timedOut = false;
    for (const entry of readdirSync(hookDir, { withFileTypes: true })) {
      if (Date.now() > scanDeadline) {
        timedOut = true;
        break;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const candidate = profilePath(hookDir, entry.name);
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (st?.isFile()) candidates.push({ candidate, mtimeMs: st.mtimeMs });
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const limit = Math.min(candidates.length, MAX_HOOK_SCAN_FILES);
    let sawTruncated = false;
    for (let i = 0; i < limit && found.size < wanted.size; i += 1) {
      if (Date.now() > scanDeadline) {
        timedOut = true;
        break;
      }
      const res = scanHookPromptsForWanted(candidates[i].candidate, wanted, found);
      if (res.truncated) sawTruncated = true;
    }
    const truncated = found.size < wanted.size && Boolean(sawTruncated || timedOut || candidates.length > MAX_HOOK_SCAN_FILES);
    return { found, truncated };
  } catch {
    return { found, truncated: true };
  }
}

function decodeHexText(hexStr) {
  if (!hexStr || !/^[0-9a-fA-F]+$/.test(hexStr) || hexStr.length % 2 !== 0) return "";
  return Buffer.from(hexStr, "hex").toString("utf8").trim();
}

function runSqliteCliLines(dbPath, sql, deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS) {
  const remainingForSqlite = deadlineAt - Date.now();
  if (remainingForSqlite <= 0) {
    return { ok: false, lines: null, reason: "query_error" };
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
    return { ok: true, lines: out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean), reason: null };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return { ok: false, lines: null, reason: "query_error" };
    }
  }
  const pyBins = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  let sawQueryError = false;
  for (const bin of pyBins) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      return { ok: false, lines: null, reason: "query_error" };
    }
    try {
      const out = execFileSync(bin, ["-c", PYTHON_SQLITE_SCRIPT, dbPath, sql], {
        encoding: "utf8",
        timeout: remaining,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return { ok: true, lines: out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean), reason: null };
    } catch (error) {
      if (error?.code !== "ENOENT") {
        sawQueryError = true;
      }
    }
  }
  return { ok: false, lines: null, reason: sawQueryError ? "query_error" : "sqlite_unavailable" };
}

function runSqliteCliQuery(dbPath, sql, deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS) {
  const res = runSqliteCliLines(dbPath, sql, deadlineAt);
  if (!res.ok) return { found: false, error: true, errorReason: res.reason, parentId: null };
  const lines = res.lines;
  if (lines.length !== 1 || !lines[0].startsWith("H:")) return { found: false, error: false, errorReason: null, parentId: null };
  const parentId = decodeHexText(lines[0].slice(2));
  return { found: true, error: false, errorReason: null, parentId: parentId || null };
}

function queryFlashAncestorsViaSqliteCli(dbPath, firstParentId, deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS) {
  const sql =
    `WITH RECURSIVE chain(depth, id, parent_id, visited) AS (`
    + `SELECT 1, s.id, COALESCE(s.parent_id, ''), ',' || s.id || ',' FROM session s WHERE s.id = ${sqlHexText(firstParentId)} `
    + `UNION ALL `
    + `SELECT c.depth + 1, p.id, COALESCE(p.parent_id, ''), c.visited || p.id || ',' `
    + `FROM chain c JOIN session p ON p.id = c.parent_id `
    + `WHERE c.parent_id != '' AND c.depth < ${MAX_ANCESTOR_DEPTH} AND instr(c.visited, ',' || p.id || ',') = 0`
    + `) `
    + `SELECT 'A:' || hex(c.id) || ':' || hex(COALESCE(`
    + `(SELECT m.id FROM message m WHERE m.session_id = c.id AND json_extract(m.data, '$.role') = 'user' ORDER BY m.time_created, m.id LIMIT 1), `
    + `(SELECT m.id FROM message m WHERE m.session_id = c.id ORDER BY m.time_created, m.id LIMIT 1), ''`
    + `)) || ':' || hex(c.parent_id) FROM chain c ORDER BY c.depth;`;
  const res = runSqliteCliLines(dbPath, sql, deadlineAt);
  const ancestors = [];
  const seenIds = new Set();
  let lastNextParent = null;
  if (res.ok && res.lines) {
    for (const line of res.lines) {
      if (!line.startsWith("A:")) continue;
      const parts = line.slice(2).split(":");
      const id = decodeHexText(parts[0] ?? "");
      const promptId = decodeHexText(parts[1] ?? "") || null;
      const nextParent = decodeHexText(parts[2] ?? "") || null;
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        ancestors.push({ id, promptId });
      }
      lastNextParent = nextParent;
    }
  }
  let truncated = false;
  if (res.ok && lastNextParent && !seenIds.has(lastNextParent)) {
    if (ancestors.length < MAX_ANCESTOR_DEPTH) {
      seenIds.add(lastNextParent);
      ancestors.push({ id: lastNextParent, promptId: null });
    } else {
      truncated = true;
    }
  }
  if (!ancestors.length) ancestors.push({ id: firstParentId, promptId: null });
  return { ancestors, foundRow: Boolean(res.ok && res.lines?.some((l) => l.startsWith("A:"))), truncated, error: !res.ok, errorReason: res.reason };
}

function resolveDirectParentFlashIdViaCli(dbPath, directParent, deadlineAt) {
  const alias = hookPromptIdForSession(null, directParent, { failClosedOnCap: true, deadlineAt });
  if (!alias.promptId) return { flashId: null, truncated: alias.truncated, error: false, errorReason: null };
  const sql = `SELECT 'H:' || hex(m.session_id) FROM message m WHERE m.id = ${sqlHexText(alias.promptId)} LIMIT 1;`;
  const res = runSqliteCliQuery(dbPath, sql, deadlineAt);
  return { flashId: res.found ? res.parentId : null, truncated: alias.truncated, error: res.error, errorReason: res.errorReason };
}

function resolveDirectParentFlashId(db, directParent, deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS) {
  const alias = hookPromptIdForSession(null, directParent, { failClosedOnCap: true, deadlineAt });
  if (!alias.promptId) return { flashId: null, truncated: alias.truncated, error: false };
  try {
    const row = db.prepare("SELECT session_id FROM message WHERE id = ? LIMIT 1").get(alias.promptId);
    const flashId = typeof row?.session_id === "string" && row.session_id.trim() ? row.session_id.trim() : null;
    return { flashId, truncated: alias.truncated, error: false };
  } catch {
    return { flashId: null, truncated: alias.truncated, error: true };
  }
}

function buildParentSessions(ancestors, extraIds = [], deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS) {
  const promptIds = ancestors.map((a) => a.promptId).filter(Boolean);
  const { found: desktopByPrompt, truncated } = hookSessionIdsForPrompts(promptIds, deadlineAt);
  const ordered = [];
  const seen = new Set();
  for (const extra of extraIds) {
    if (typeof extra === "string" && extra.trim() && !seen.has(extra.trim())) {
      seen.add(extra.trim());
      ordered.push(extra.trim());
    }
  }
  for (const anc of ancestors) {
    const alias = anc.promptId ? desktopByPrompt.get(anc.promptId) : null;
    if (alias && !seen.has(alias)) {
      seen.add(alias);
      ordered.push(alias);
    }
    if (anc.id && !seen.has(anc.id)) {
      seen.add(anc.id);
      ordered.push(anc.id);
    }
  }
  return { parentSessions: ordered.length ? ordered : null, truncated };
}

function queryFlashSessionViaSqliteCli(dbPath, sessionId, promptId, filePath, directParentId = null) {
  const deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS;
  const sid = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
  const directPid = typeof promptId === "string" && promptId.trim() ? promptId.trim() : null;
  const directParent = typeof directParentId === "string" && directParentId.trim() ? directParentId.trim() : null;
  if (directParent) {
    let walked = queryFlashAncestorsViaSqliteCli(dbPath, directParent, deadlineAt);
    let extraErr = false;
    let extraReason = walked.errorReason;
    let extraTrunc = false;
    if (!walked.error && !walked.foundRow) {
      const resolved = resolveDirectParentFlashIdViaCli(dbPath, directParent, deadlineAt);
      if (resolved.error) {
        extraErr = true;
        extraReason = resolved.errorReason ?? extraReason;
      }
      if (resolved.truncated) extraTrunc = true;
      if (resolved.flashId && resolved.flashId !== directParent) {
        walked = queryFlashAncestorsViaSqliteCli(dbPath, resolved.flashId, deadlineAt);
        extraReason = walked.errorReason ?? extraReason;
      }
    }
    const built = buildParentSessions(walked.ancestors, [directParent], deadlineAt);
    return {
      isSubagent: true,
      parentSessionId: directParent,
      parentSessions: built.parentSessions,
      unresolved: false,
      unresolvedParents: Boolean(walked.error || walked.truncated || extraErr || extraTrunc || built.truncated),
      errorReason: extraReason,
    };
  }
  let lookup = { found: false, error: false, errorReason: null, parentId: null };
  let hadError = false;
  let errorReason = null;
  if (directPid && sid) {
    const sql =
      `SELECT 'H:' || hex(COALESCE(parent_id, '')) FROM (`
      + `SELECT 0 AS prio, s.parent_id FROM message m JOIN session s ON s.id=m.session_id WHERE m.id=${sqlHexText(directPid)} `
      + `UNION ALL `
      + `SELECT 1 AS prio, parent_id FROM session WHERE id=${sqlHexText(sid)} `
      + `ORDER BY prio LIMIT 1);`;
    lookup = runSqliteCliQuery(dbPath, sql, deadlineAt);
  } else if (directPid) {
    const sql = `SELECT 'H:' || hex(COALESCE(s.parent_id, '')) FROM message m JOIN session s ON s.id=m.session_id WHERE m.id=${sqlHexText(directPid)} LIMIT 1;`;
    lookup = runSqliteCliQuery(dbPath, sql, deadlineAt);
  } else if (sid) {
    lookup = runSqliteCliQuery(
      dbPath,
      `SELECT 'H:' || hex(COALESCE(parent_id, '')) FROM session WHERE id=${sqlHexText(sid)} LIMIT 1;`,
      deadlineAt,
    );
  }
  if (lookup.error) {
    hadError = true;
    errorReason = lookup.errorReason ?? errorReason;
  }
  let truncated = false;
  if (!lookup.found) {
    const alias = hookPromptIdForSession(filePath, sid, { deadlineAt });
    truncated = alias.truncated;
    if (alias.promptId) {
      const sql = `SELECT 'H:' || hex(COALESCE(s.parent_id, '')) FROM message m JOIN session s ON s.id=m.session_id WHERE m.id=${sqlHexText(alias.promptId)} LIMIT 1;`;
      lookup = runSqliteCliQuery(dbPath, sql, deadlineAt);
      if (lookup.error) {
        hadError = true;
        errorReason = lookup.errorReason ?? errorReason;
      }
    }
  }
  if (!lookup.found) {
    return {
      isSubagent: false,
      parentSessionId: null,
      parentSessions: null,
      unresolved: Boolean(truncated || hadError),
      unresolvedParents: false,
      errorReason,
    };
  }
  if (!lookup.parentId) {
    return { isSubagent: false, parentSessionId: null, parentSessions: null, unresolved: false, unresolvedParents: false, errorReason: null };
  }
  const walked = queryFlashAncestorsViaSqliteCli(dbPath, lookup.parentId, deadlineAt);
  const built = buildParentSessions(walked.ancestors, [], deadlineAt);
  return {
    isSubagent: true,
    parentSessionId: lookup.parentId,
    parentSessions: built.parentSessions,
    unresolved: false,
    unresolvedParents: Boolean(walked.error || walked.truncated || built.truncated),
    errorReason: walked.errorReason,
  };
}

function queryFlashSubagentBatchViaSqliteCli(dbPath, promptIds, sessionIds) {
  const hits = new Set();
  const prompts = [...new Set(promptIds.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))];
  const sessions = [...new Set(sessionIds.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim()))];
  if (!prompts.length && !sessions.length) return { hits, failed: false };
  const deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS;
  for (let i = 0; i < Math.max(prompts.length, sessions.length); i += SQLITE_BATCH_SIZE) {
    if (deadlineAt - Date.now() <= 0) return { hits, failed: true };
    const pChunk = prompts.slice(i, i + SQLITE_BATCH_SIZE);
    const sChunk = sessions.slice(i, i + SQLITE_BATCH_SIZE);
    const parts = [];
    if (pChunk.length) {
      parts.push(
        `SELECT 'P:' || hex(m.id) FROM message m JOIN session s ON s.id=m.session_id `
        + `WHERE m.id IN (${pChunk.map(sqlHexText).join(",")}) AND COALESCE(s.parent_id, '') != ''`,
      );
    }
    if (sChunk.length) {
      parts.push(
        `SELECT 'S:' || hex(id) FROM session `
        + `WHERE id IN (${sChunk.map(sqlHexText).join(",")}) AND COALESCE(parent_id, '') != ''`,
      );
    }
    if (!parts.length) continue;
    const res = runSqliteCliLines(dbPath, `${parts.join(" UNION ALL ")};`, deadlineAt);
    if (!res.ok) return { hits, failed: true };
    for (const line of res.lines) {
      if (line.startsWith("P:")) {
        const id = decodeHexText(line.slice(2));
        if (id) hits.add(`p:${id}`);
      } else if (line.startsWith("S:")) {
        const id = decodeHexText(line.slice(2));
        if (id) hits.add(`s:${id}`);
      }
    }
  }
  return { hits, failed: false };
}

function lookupFlashParent(db, sessionId, promptId) {
  if (!db) return { found: false, error: false, parentId: null };
  try {
    if (typeof promptId === "string" && promptId) {
      const byPrompt = db.prepare(
        "SELECT s.parent_id FROM message m JOIN session s ON s.id=m.session_id WHERE m.id=? LIMIT 1",
      ).get(promptId);
      if (byPrompt) {
        const parentId = typeof byPrompt.parent_id === "string" ? byPrompt.parent_id.trim() : "";
        return { found: true, error: false, parentId: parentId || null };
      }
    }
    if (typeof sessionId === "string" && sessionId) {
      const bySession = db.prepare("SELECT parent_id FROM session WHERE id=? LIMIT 1").get(sessionId);
      if (bySession) {
        const parentId = typeof bySession.parent_id === "string" ? bySession.parent_id.trim() : "";
        return { found: true, error: false, parentId: parentId || null };
      }
    }
  } catch {
    return { found: false, error: true, parentId: null };
  }
  return { found: false, error: false, parentId: null };
}

function walkFlashAncestors(db, firstParentId) {
  const ancestors = [];
  const seen = new Set();
  let hadError = false;
  let foundFirstRow = false;
  const findSession = db.prepare("SELECT id, parent_id FROM session WHERE id=? LIMIT 1");
  const findUserMsg = db.prepare(
    "SELECT id FROM message WHERE session_id=? AND json_extract(data, '$.role')='user' ORDER BY time_created, id LIMIT 1",
  );
  const findAnyMsg = db.prepare("SELECT id FROM message WHERE session_id=? ORDER BY time_created, id LIMIT 1");
  let cur = firstParentId;
  while (cur && ancestors.length < MAX_ANCESTOR_DEPTH && !seen.has(cur)) {
    seen.add(cur);
    let row = null;
    try { row = findSession.get(cur); } catch { hadError = true; }
    if (ancestors.length === 0 && row) foundFirstRow = true;
    let promptId = null;
    try {
      const msg = findUserMsg.get(cur) ?? findAnyMsg.get(cur);
      if (typeof msg?.id === "string" && msg.id.trim()) promptId = msg.id.trim();
    } catch {
      try {
        const msg = findAnyMsg.get(cur);
        if (typeof msg?.id === "string" && msg.id.trim()) promptId = msg.id.trim();
      } catch { hadError = true; }
    }
    ancestors.push({ id: cur, promptId });
    const nextParent = typeof row?.parent_id === "string" ? row.parent_id.trim() : "";
    cur = nextParent || null;
  }
  return { ancestors, foundFirstRow, truncated: Boolean(cur && !seen.has(cur)), error: hadError };
}

function inspectFlashParent(db, sessionId, promptId, cliSubagentIds, failClosed = false) {
  if (failClosed && (promptId || sessionId)) return { isSubagent: true, failed: true };
  if (db) {
    const res = lookupFlashParent(db, sessionId, promptId);
    return { isSubagent: Boolean(res.parentId || res.error), failed: Boolean(res.error) };
  }
  if (cliSubagentIds) {
    return {
      isSubagent: Boolean(
        (typeof promptId === "string" && promptId && cliSubagentIds.has(`p:${promptId}`))
        || (typeof sessionId === "string" && sessionId && cliSubagentIds.has(`s:${sessionId}`)),
      ),
      failed: false,
    };
  }
  return { isSubagent: false, failed: false };
}

export function inspectFlashSession(sessionId, promptId, filePath, directParentId = null) {
  const empty = {
    isSubagent: false,
    parentSessionId: null,
    parentSessions: null,
    unresolved: false,
    unresolvedParents: false,
    errorReason: null,
  };
  const directParent = typeof directParentId === "string" && directParentId.trim() ? directParentId.trim() : null;
  if (!sessionId && !promptId && !filePath && !directParent) return empty;
  const dbPath = flashFile();
  let hasDb = false;
  try {
    hasDb = Boolean(statSync(dbPath, { throwIfNoEntry: false })?.isFile());
  } catch {
    hasDb = false;
  }
  if (!hasDb) {
    return directParent
      ? { isSubagent: true, parentSessionId: directParent, parentSessions: [directParent], unresolved: false, unresolvedParents: false, errorReason: null }
      : empty;
  }
  if (!process.getBuiltinModule?.("node:sqlite")?.DatabaseSync) {
    return queryFlashSessionViaSqliteCli(dbPath, sessionId, promptId, filePath, directParent);
  }
  const deadlineAt = Date.now() + SQLITE_CLI_BUDGET_MS;
  let db;
  try {
    db = openFlash(dbPath);
    if (directParent) {
      let walked = walkFlashAncestors(db, directParent);
      let extraErr = false;
      let extraTrunc = false;
      if (!walked.error && !walked.foundFirstRow) {
        const resolved = resolveDirectParentFlashId(db, directParent, deadlineAt);
        if (resolved.error) extraErr = true;
        if (resolved.truncated) extraTrunc = true;
        if (resolved.flashId && resolved.flashId !== directParent) {
          walked = walkFlashAncestors(db, resolved.flashId);
        }
      }
      const built = buildParentSessions(walked.ancestors, [directParent], deadlineAt);
      return {
        isSubagent: true,
        parentSessionId: directParent,
        parentSessions: built.parentSessions,
        unresolved: false,
        unresolvedParents: Boolean(walked.error || walked.truncated || extraErr || extraTrunc || built.truncated),
        errorReason: (walked.error || extraErr) ? "query_error" : null,
      };
    }
    const sid = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
    const directPid = (typeof promptId === "string" && promptId.trim()) ? promptId.trim() : null;
    let lookup = { found: false, error: false, parentId: null };
    let hadError = false;
    if (directPid || sid) {
      lookup = lookupFlashParent(db, sid, directPid);
      if (lookup.error) hadError = true;
    }
    let truncated = false;
    if (!lookup.found) {
      const alias = hookPromptIdForSession(filePath, sid, { deadlineAt });
      truncated = alias.truncated;
      if (alias.promptId) {
        lookup = lookupFlashParent(db, null, alias.promptId);
        if (lookup.error) hadError = true;
      }
    }
    if (!lookup.found) {
      return {
        isSubagent: false,
        parentSessionId: null,
        parentSessions: null,
        unresolved: Boolean(truncated || hadError),
        unresolvedParents: false,
        errorReason: hadError ? "query_error" : null,
      };
    }
    if (!lookup.parentId) return empty;
    const walked = walkFlashAncestors(db, lookup.parentId);
    const built = buildParentSessions(walked.ancestors, [], deadlineAt);
    return {
      isSubagent: true,
      parentSessionId: lookup.parentId,
      parentSessions: built.parentSessions,
      unresolved: false,
      unresolvedParents: Boolean(walked.error || walked.truncated || built.truncated),
      errorReason: walked.error ? "query_error" : null,
    };
  } catch {
    if (directParent) {
      return {
        isSubagent: true,
        parentSessionId: directParent,
        parentSessions: [directParent],
        unresolved: false,
        unresolvedParents: true,
        errorReason: "query_error",
      };
    }
    return {
      isSubagent: false,
      parentSessionId: null,
      parentSessions: null,
      unresolved: true,
      unresolvedParents: false,
      errorReason: "query_error",
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function findFlashParent(sessionId, promptId, filePath) {
  return inspectFlashSession(sessionId, promptId, filePath).parentSessionId;
}

export function isFlashSubagent(sessionId, promptId, filePath) {
  return inspectFlashSession(sessionId, promptId, filePath).isSubagent;
}

export function normalizeFlash(scan, db, filterSetup, cliSubagentIds = null, failClosed = false) {
  for (const segment of scan.events) {
    if (segment.kind !== "segment") continue;
    const user = segment.entries.find(e => e.type === "user" && e.promptId);
    const text = promptText(visibleText(user?.message));
    const privateInline = Boolean(
      setupRequest(text, filterSetup) ||
      segment.entries.some(e => e.message && (isSetupMessage(e.message) || hasMemoryCleanupCall(e.message))),
    );
    const parentCheck = inspectFlashParent(db, user?.sessionId, user?.promptId, cliSubagentIds, failClosed);
    let hidden = !text || parseCommand(text) || privateInline || parentCheck.isSubagent;
    let privateTurn = privateInline || parentCheck.failed;
    const entries = [], indices = [], seen = new Set();
    for (const [i, entry] of segment.entries.entries()) {
      if (hidden || !entry.uuid) continue;
      const push = record => { entries.push(record); indices.push(segment.entryIndices[i]); };
      if (entry === user) {
        push({ ...entry, promptSource: "typed", message: { role: "user", content: text } });
      } else if (entry.type === "assistant" && entry.message?.stop_reason === "tool_use") {
        const inlineTools = Array.isArray(entry.message?.content)
          && entry.message.content.some(b => b?.type === "tool_use" && typeof b?.name === "string" && b.name.trim());
        if (!db) {
          if (!inlineTools) {
            // Opaque Flash tool_use placeholder without an open Flash DB:
            // fail closed so cleanup/setup turns and later compactions cannot leak.
            hidden = true;
            privateTurn = true;
            break;
          }
          continue;
        }
        let loaded;
        try {
          loaded = loadTools(db, user, entry);
        } catch {
          hidden = true;
          privateTurn = true;
          break;
        }
        if (
          !inlineTools
          && (
            !loaded.length
            || loaded.some(part => !part?.state || !["completed", "error"].includes(part.state.status))
          )
        ) {
          // Opaque Flash tool_use placeholder whose tool parts are missing,
          // mismatched, or not yet finalized: fail closed so cleanup/setup turns
          // and subsequent compaction summaries cannot leak.
          hidden = true;
          privateTurn = true;
          break;
        }
        const calls = [], results = [];
        for (const part of loaded) {
          const pair = captureFlashTool(part);
          if (pair?.privateTurn) { hidden = true; privateTurn = true; break; }
          if (!pair || seen.has(pair.call.id)) continue;
          const { call, content } = pair;
          seen.add(call.id);
          calls.push({ type: "tool_use", id: call.id, name: call.name, input: JSON.parse(call.arguments) });
          results.push({ type: "tool_result", tool_use_id: call.id, content });
        }
        if (!hidden && calls.length) {
          push({ ...entry, message: { role: "assistant", content: calls } });
          push({ type: "user", timestamp: entry.timestamp, message: { role: "user", content: results } });
        }
      } else if (entry.type === "assistant") {
        push({ ...entry, message: { role: "assistant", content: visibleText(entry.message) } });
      }
    }
    if (privateTurn || (failClosed && segment.entries.some(e => e.type === "assistant" && e.message?.stop_reason === "tool_use"))) {
      const firstIdx = segment.entryIndices[0] ?? segment.startIndex;
      if (Number.isInteger(firstIdx)) segment.privateTurnStart = firstIdx;
    }
    segment.entries = hidden ? [] : entries;
    segment.entryIndices = hidden ? [] : indices;
  }
  return scan;
}

export function normalizeHook(scan, file) {
  let db;
  let cliSubagentIds = null;
  let failClosed = false;
  try {
    const isHookLog = file && dirname(file) === profilePath(homedir(), ".qwenworkcn/logs/hooks") &&
      lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
      scan.events.some(e => e.kind === "segment");
    if (isHookLog) {
      const dbPath = flashFile();
      let hasDb = false;
      try {
        hasDb = Boolean(statSync(dbPath, { throwIfNoEntry: false })?.isFile());
      } catch {
        failClosed = true;
      }
      if (hasDb) {
        const hasBuiltinSqlite = Boolean(process.getBuiltinModule?.("node:sqlite")?.DatabaseSync);
        if (hasBuiltinSqlite) {
          try {
            db = openFlash(dbPath);
          } catch {
            failClosed = true;
          }
        } else {
          const promptIds = [];
          const sessionIds = [];
          for (const segment of scan.events) {
            if (segment.kind !== "segment") continue;
            const user = segment.entries.find(e => e.type === "user" && e.promptId);
            if (user?.promptId) promptIds.push(user.promptId);
            if (user?.sessionId) sessionIds.push(user.sessionId);
          }
          if (promptIds.length || sessionIds.length) {
            const batch = queryFlashSubagentBatchViaSqliteCli(dbPath, promptIds, sessionIds);
            cliSubagentIds = batch.hits;
            failClosed = batch.failed;
          }
        }
      }
    }
    return normalizeFlash(scan, db, undefined, cliSubagentIds, failClosed);
  } finally { db?.close(); }
}
