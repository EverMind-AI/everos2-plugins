import { resolveLineage } from "../../../core/history/import/lineage.mjs";
/** Offline discovery, session-scoped stamps, privacy checks and readers for Pi, OpenCode, DSH, Hermes and Cursor CLI. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { blocksReplay } from "../../../core/tools/command-input.js";
import {
  buildScanFromRaw,
  fileIdentity,
} from "../generic/generic-transcript.js";
import {
  extractText,
  parseTimestampMs,
  stripInjectedEverosContext,
} from "../generic/generic-turn.js";
import { scanCompactions as cursorScanCompactions } from "../cursor/transcript.js";
import { sessionEventsToHistory } from "../dsh/transcript.js";
import { decodeZstdFirstLine, decodeZstdFrames, hasZstdSupport } from "./zstd-frames.mjs";

const HERMES_RESET_END_REASONS = new Set([
  "session_reset", "session_switch", "idle", "daily", "suspended", "resume_pending_expired",
]);
const HERMES_MEMORY_CONTEXT_RE = /<\s*memory-context\s*>[\s\S]*?<\s*\/\s*memory-context\s*>/gi;
const HERMES_EVEROS_MEMORY_RE = /<\s*everos_memory\s*>[\s\S]*?<\s*\/\s*everos_memory\s*>/gi;
const CURSOR_BOUNDARY_WARNING =
  "Cursor history import covers Cursor CLI sessions only (Cursor IDE state.vscdb and tool results are not included).";

export function within(root, dir) {
  // Project imports supply verified, exact session directories. Older
  // review flows supply one or more recursive roots.
  if (root instanceof Set) return root.has(dir);
  if (Array.isArray(root)) return root.some(folder => within(folder, dir));
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return false;
  const target = fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
  const rel = path.relative(root, target);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

export function validPathId(value) {
  return typeof value === "string" && /^[\w-]{1,64}$/.test(value);
}

export function validDbId(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 && !/[\0\r\n]/.test(value);
}

export function fileStamp(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return "missing";
  if (!stat.isFile()) throw new Error("Expected a regular transcript");
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function directories(root) {
  if (!root || !fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => path.join(root, d.name));
}

function openSqliteReadOnly(dbPath) {
  const { DatabaseSync } = process.getBuiltinModule?.("node:sqlite") ?? {};
  if (!DatabaseSync) throw new Error("SQLite unavailable");
  return new DatabaseSync(dbPath, { readOnly: true });
}

function parseJsonSafe(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try { return JSON.parse(trimmed); } catch { return fallback; }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseJsonStrictObject(raw, label) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== "string") throw new Error(`Malformed ${label}.`);
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error(`Malformed ${label}.`); }
  if (!isPlainObject(parsed)) throw new Error(`Malformed ${label}.`);
  return parsed;
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function tableColumns(db, name) {
  return new Set(db.prepare(`PRAGMA table_info("${name}")`).all().map(r => r.name));
}

function stripHermesInjected(text) {
  return stripInjectedEverosContext(
    String(text ?? "")
      .replace(HERMES_MEMORY_CONTEXT_RE, "")
      .replace(HERMES_EVEROS_MEMORY_RE, ""),
  );
}

function extractCursorUserQuery(content) {
  const text = extractText(content);
  const match = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  return (match ? match[1] : text.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, "")).trim();
}

function parseJsonlLines(text) {
  const rows = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); }
    catch { throw new Error("Malformed JSONL. No messages sent from this transcript."); }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Pi Coding Agent (~/.pi/agent/sessions/--<encoded-cwd>--/*.jsonl)
// ---------------------------------------------------------------------------

function parsePiTranscript(file) {
  const text = fs.readFileSync(file, "utf8");
  const stat = fs.statSync(file);
  const rows = parseJsonlLines(text);
  const header = rows[0];
  if (!header || header.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string") {
    return null;
  }
  const entries = rows.slice(1);
  const isTree = entries.some(e => typeof e?.id === "string");
  let branch;
  if (isTree && entries.length) {
    const byId = new Map();
    for (const entry of entries) {
      if (typeof entry?.id === "string") byId.set(entry.id, entry);
    }
    let cur = [...entries].reverse().find(e => typeof e?.id === "string");
    const seen = new Set();
    branch = [];
    while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
      seen.add(cur.id);
      branch.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    branch.reverse();
  } else {
    branch = entries;
  }

  let title;
  let lastActivity = 0;
  for (const entry of branch) {
    if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
      title = entry.name.trim();
    }
    if (entry.type === "message" && ["user", "assistant"].includes(entry.message?.role)) {
      const ts = parseTimestampMs(entry.message?.timestamp ?? entry.timestamp);
      if (ts !== undefined) lastActivity = Math.max(lastActivity, ts);
    }
  }
  return {
    header,
    entries,
    branch,
    title,
    lastActivity: lastActivity || null,
    fileId: fileIdentity(stat.ino, text),
    ino: stat.ino,
    baseTs: parseTimestampMs(header.timestamp) ?? parseTimestampMs(stat.birthtimeMs) ?? parseTimestampMs(stat.mtimeMs),
  };
}

export function discoverPi(roots, workspace, add, counters, recent = false, locate) {
  const dirs = [];
  const seenDirs = new Set();
  const pushDir = dir => {
    if (!dir || !fs.existsSync(dir)) return;
    const resolved = fs.realpathSync(dir);
    if (seenDirs.has(resolved)) return;
    seenDirs.add(resolved);
    dirs.push(resolved);
  };
  for (const root of roots) {
    if (!root) continue;
    const sessionsDir = path.join(root, "sessions");
    if (fs.existsSync(sessionsDir)) {
      pushDir(sessionsDir);
      for (const sub of directories(sessionsDir)) pushDir(sub);
    } else if (fs.existsSync(root) && fs.statSync(root).isDirectory()) {
      // Allow PI_CODING_AGENT_SESSION_DIR pointing directly at a session folder.
      pushDir(root);
      for (const sub of directories(root)) pushDir(sub);
    }
  }
  for (const dir of dirs) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const file = path.join(dir, entry.name);
      try {
        const before = fileStamp(file);
        if (locate || workspace instanceof Set) {
          const fd = fs.openSync(file, "r");
          try {
            const buf = Buffer.alloc(65536);
            const line = buf.toString("utf8",0,fs.readSync(fd,buf,0,buf.length,0)).split("\n",1)[0];
            const header = JSON.parse(line);
            if (header.type !== "session" || !validPathId(header.id)) continue;
            if (locate) {
              locate(header.id, header.cwd, fs.fstatSync(fd).mtimeMs);
              continue;
            }
            if (!within(workspace, header.cwd)) continue;
          } finally { fs.closeSync(fd); }
        }
        const parsed = parsePiTranscript(file);
        if (!parsed || !validPathId(parsed.header.id)) continue;
        const time = recent
          ? (parsed.lastActivity ? new Date(parsed.lastActivity).toISOString() : null)
          : (parsed.lastActivity ? new Date(parsed.lastActivity).toISOString() : parsed.header.timestamp);
        add("pi", file, {
          id: parsed.header.id,
          cwd: parsed.header.cwd,
          time,
          ...(parsed.title ? { title: parsed.title } : {}),
        }, before);
      } catch {
        counters.unreadable++;
      }
    }
  }
}

export function readPiSnapshot(item, workspace) {
  const parsed = parsePiTranscript(item.file);
  if (!parsed || !within(workspace, parsed.header.cwd)) {
    throw new Error("Contains history from a different workspace.");
  }
  // Fail-closed: scan every user message across the entire session file, including abandoned branches.
  for (const entry of parsed.entries) {
    if (entry?.type === "message" && entry.message?.role === "user") {
      const text = stripInjectedEverosContext(extractText(entry.message.content));
      if (text && blocksReplay(text)) return null;
    }
  }
  const raw = [];
  for (let i = 0; i < parsed.branch.length; i += 1) {
    const entry = parsed.branch[i];
    const ts = parseTimestampMs(entry.message?.timestamp ?? entry.timestamp);
    const id = entry.id ?? `pi_e${i}`;
    if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      const msg = entry.message;
      const role = String(msg.role ?? "");
      if (role === "user") {
        raw.push({ role: "user", content: msg.content, id, turnId: id, ts, entryIndex: i });
      } else if (role === "assistant") {
        raw.push({ role: "assistant", content: msg.content, id, ts, entryIndex: i });
      } else if (role === "toolResult") {
        raw.push({
          role: "tool",
          content: msg.content,
          toolCallId: msg.toolCallId ?? msg.tool_call_id,
          id,
          ts,
          entryIndex: i,
        });
      }
    } else if (entry.type === "compaction") {
      raw.push({ role: "compaction", id, ts, summary: entry.summary ?? "", entryIndex: i });
    }
  }
  return buildScanFromRaw(raw, {
    fileId: parsed.fileId,
    ino: parsed.ino,
    baseTs: parsed.baseTs,
    turnKey: "pi-history",
    agentId: "pi",
  });
}

// ---------------------------------------------------------------------------
// OpenCode (~/.local/share/opencode/opencode.db)
// ---------------------------------------------------------------------------

function resolveOpenCodeDb(root) {
  if (!root || !fs.existsSync(root)) return null;
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isFile()) return root;
  const candidate = path.join(root, "opencode.db");
  return fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile() ? candidate : null;
}

function openCodeRevertCutoff(revertRaw) {
  const parsed = parseJsonSafe(revertRaw);
  return typeof parsed?.messageID === "string" && parsed.messageID ? parsed.messageID : null;
}

function applyOpenCodeRevert(messages, cutoffId) {
  if (!cutoffId) return messages;
  const idx = messages.findIndex(m => m.id === cutoffId);
  if (idx !== -1) return messages.slice(0, idx);
  return messages.filter(m => m.id < cutoffId);
}

export function opencodeStamp(item) {
  if (!item?.file || !fs.existsSync(item.file)) return "missing";
  const db = openSqliteReadOnly(item.file);
  try {
    const session = db.prepare(
      "SELECT directory, revert, time_updated, parent_id FROM session WHERE id = ?",
    ).get(item.id);
    if (!session) return "missing";
    if (typeof session.parent_id === "string" && session.parent_id.trim()) return "excluded";
    const msg = db.prepare(
      "SELECT COUNT(*) AS n, COALESCE(MAX(time_updated), 0) AS u, COALESCE(MAX(id), '') AS m FROM message WHERE session_id = ?",
    ).get(item.id);
    const part = db.prepare(
      "SELECT COUNT(*) AS n, COALESCE(MAX(time_updated), 0) AS u, COALESCE(MAX(id), '') AS m FROM part WHERE session_id = ?",
    ).get(item.id);
    const raw = JSON.stringify([
      session.directory ?? "", session.revert ?? "", session.time_updated ?? 0, session.parent_id ?? "",
      msg.n, msg.u, msg.m, part.n, part.u, part.m,
    ]);
    return "opencode:" + createHash("sha256").update(raw).digest("hex");
  } finally {
    db.close();
  }
}

export function opencodeMtime(item) {
  const db = openSqliteReadOnly(item.file);
  try {
    const s = db.prepare("SELECT time_updated, time_created FROM session WHERE id = ?").get(item.id);
    if (!s) throw new Error("OpenCode session is no longer available.");
    const m = db.prepare("SELECT COALESCE(MAX(time_updated), 0) AS u FROM message WHERE session_id = ?").get(item.id);
    const p = db.prepare("SELECT COALESCE(MAX(time_updated), 0) AS u FROM part WHERE session_id = ?").get(item.id);
    return Math.max(
      parseTimestampMs(s.time_updated) ?? parseTimestampMs(s.time_created) ?? 0,
      parseTimestampMs(m?.u) ?? 0,
      parseTimestampMs(p?.u) ?? 0,
    );
  } finally {
    db.close();
  }
}

export function discoverOpenCode(roots, workspace, add, warnings, recent = false, locate) {
  const seen = new Set();
  for (const root of roots) {
    const dbPath = resolveOpenCodeDb(root);
    if (!dbPath) continue;
    const resolved = fs.realpathSync(dbPath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    let db;
    try {
      db = openSqliteReadOnly(resolved);
    } catch {
      warnings.push("Cannot read an OpenCode database. Check permissions and Node.js SQLite support.");
      continue;
    }
    try {
      if (!hasTable(db, "session") || !hasTable(db, "message") || !hasTable(db, "part")) continue;
      if (locate) {
        for (const row of db.prepare("SELECT id, directory, time_updated, time_created FROM session WHERE coalesce(parent_id, '') = ''").iterate()) {
          if (validDbId(row.id)) locate(row.id, row.directory, parseTimestampMs(row.time_updated ?? row.time_created));
        }
        continue;
      }
      const sessions = db.prepare(
        "SELECT id, directory, title, revert, time_created, time_updated FROM session WHERE coalesce(parent_id, '') = ''",
      ).all();
      const msgQuery = db.prepare(
        "SELECT id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC",
      );
      const partMetaQuery = db.prepare(
        "SELECT COALESCE(MAX(time_updated), 0) AS max_u, COALESCE(SUM(length(data)), 0) AS bytes FROM part WHERE session_id = ?",
      );
      for (const row of sessions) {
        if (!validDbId(row.id) || !within(workspace, row.directory)) continue;
        const allMsgs = msgQuery.all(row.id);
        if (!allMsgs.length) continue;
        const activeMsgs = applyOpenCodeRevert(allMsgs, openCodeRevertCutoff(row.revert));
        let lastActivity = 0;
        let hasConversational = false;
        let msgBytes = 0;
        let maxMsgUpdated = 0;
        for (const m of allMsgs) {
          msgBytes += Buffer.byteLength(String(m.data ?? ""));
          const upd = parseTimestampMs(m.time_updated);
          if (upd !== undefined) maxMsgUpdated = Math.max(maxMsgUpdated, upd);
        }
        for (const m of activeMsgs) {
          const info = parseJsonSafe(m.data, {});
          if ((info?.role === "user" || info?.role === "assistant") && !info?.summary) {
            hasConversational = true;
            const ts = parseTimestampMs(info?.time?.completed ?? info?.time?.created ?? m.time_created);
            if (ts !== undefined) lastActivity = Math.max(lastActivity, ts);
          }
        }
        if (!hasConversational) continue;
        const partMeta = partMetaQuery.get(row.id);
        const mtime = Math.max(
          parseTimestampMs(row.time_updated) ?? parseTimestampMs(row.time_created) ?? 0,
          maxMsgUpdated,
          parseTimestampMs(partMeta?.max_u) ?? 0,
        );
        const size = msgBytes + Number(partMeta?.bytes ?? 0);
        const before = opencodeStamp({ file: resolved, id: row.id });
        const time = recent
          ? (lastActivity ? new Date(lastActivity).toISOString() : null)
          : new Date(lastActivity || parseTimestampMs(row.time_updated) || parseTimestampMs(row.time_created) || mtime).toISOString();
        add("opencode", resolved, {
          id: row.id,
          cwd: row.directory,
          time,
          mtime,
          size,
          ...(row.title ? { title: row.title } : {}),
        }, before);
      }
    } catch {
      warnings.push("Cannot read an OpenCode database. Check permissions and Node.js SQLite support.");
    } finally {
      db.close();
    }
  }
}

export function readOpenCodeSnapshot(item, workspace) {
  const db = openSqliteReadOnly(item.file);
  try {
    const session = db.prepare("SELECT id, directory, revert, time_created, parent_id FROM session WHERE id = ?").get(item.id);
    if (!session || !within(workspace, session.directory)) {
      throw new Error("Contains history from a different workspace.");
    }
    if (typeof session.parent_id === "string" && session.parent_id.trim()) {
      throw new Error("OpenCode subagent session is excluded from history import.");
    }
    const allMsgs = db.prepare(
      "SELECT id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC",
    ).all(item.id);
    const allParts = db.prepare(
      "SELECT id, message_id, time_created, data FROM part WHERE session_id = ? ORDER BY message_id ASC, time_created ASC, id ASC",
    ).all(item.id);
    const partsByMsg = new Map();
    for (const p of allParts) {
      const parsed = parseJsonStrictObject(p.data, "OpenCode part data");
      const list = partsByMsg.get(p.message_id) ?? [];
      list.push(parsed);
      partsByMsg.set(p.message_id, list);
    }

    // Fail-closed: strictly parse every message row (including reverted rows) and require a valid role
    // so corrupt or empty `{}` metadata can never hide an /off command stored in `part`.
    const parsedInfoById = new Map();
    for (const m of allMsgs) {
      const info = parseJsonStrictObject(m.data, "OpenCode message data");
      if (typeof info.role !== "string" || !info.role.trim()) {
        throw new Error("Malformed OpenCode message data.");
      }
      parsedInfoById.set(m.id, info);
      if (info.role === "user") {
        const text = stripInjectedEverosContext(extractText(partsByMsg.get(m.id) ?? info.content ?? ""));
        if (text && blocksReplay(text)) return null;
      }
    }
    for (const [msgId, parts] of partsByMsg.entries()) {
      if (!parsedInfoById.has(msgId)) {
        const text = stripInjectedEverosContext(extractText(parts));
        if (text && blocksReplay(text)) return null;
      }
    }

    const activeMsgs = applyOpenCodeRevert(allMsgs, openCodeRevertCutoff(session.revert));
    const raw = [];
    for (let i = 0; i < activeMsgs.length; i += 1) {
      const m = activeMsgs[i];
      const info = parsedInfoById.get(m.id);
      const parts = partsByMsg.get(m.id) ?? info.content ?? [];
      const ts = parseTimestampMs(info?.time?.created ?? m.time_created);
      if (info?.role === "assistant" && info?.summary) {
        if (info.finish && !info.error) {
          raw.push({ role: "compaction", id: m.id, ts, summary: extractText(parts), entryIndex: i });
        }
        continue;
      }
      if (info?.role === "user") {
        raw.push({ role: "user", content: parts, id: m.id, turnId: m.id, ts, entryIndex: i });
      } else if (info?.role === "assistant") {
        raw.push({ role: "assistant", content: parts, id: m.id, ts, entryIndex: i });
      }
    }
    return buildScanFromRaw(raw, {
      fileId: `opencode:${item.id}`,
      baseTs: parseTimestampMs(session.time_created),
      turnKey: "opencode-sync",
      agentId: "opencode",
    });
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// DeepSeek Harness / DSH (~/.dsh/sessions/--<cwd>--/<sid>/session.v4.jsonl[.zstd])
// ---------------------------------------------------------------------------

function readDshLog(file, { headerOnly = false } = {}) {
  let text;
  if (file.endsWith(".zstd")) {
    const buf = fs.readFileSync(file);
    text = headerOnly
      ? decodeZstdFirstLine(buf)
      : decodeZstdFrames(buf, Number.POSITIVE_INFINITY, { allowTorn: false }).text;
  } else {
    text = fs.readFileSync(file, "utf8");
    if (headerOnly) {
      const nl = text.indexOf("\n");
      if (nl !== -1) text = text.slice(0, nl);
    }
  }
  const rows = parseJsonlLines(text);
  const header = rows[0];
  if (!header || header.type !== "session" || header.version !== 4 || typeof header.id !== "string" || typeof header.cwd !== "string") {
    return null;
  }
  const isSubagent = header.origin === "subagent"
    || Boolean(header.parentSession)
    || Boolean(header.parent_session_id)
    || (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0);
  if (isSubagent) return null;
  return { header, events: rows.slice(1), firstLine: JSON.stringify(header) };
}

export function discoverDsh(roots, workspace, add, counters, recent = false, locate) {
  for (const root of roots) {
    if (!root) continue;
    const sessionsRoot = path.join(root, "sessions");
    if (!fs.existsSync(sessionsRoot)) continue;
    for (const projDir of directories(sessionsRoot)) {
      for (const sessDir of directories(projDir)) {
        for (const name of ["session.v4.jsonl.zstd", "session.v4.jsonl"]) {
          const file = path.join(sessDir, name);
          if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
          if (file.endsWith(".zstd") && !hasZstdSupport()) {
            counters.compressed++;
            continue;
          }
          try {
            const before = fileStamp(file);
            const parsed = readDshLog(file, { headerOnly: !!locate || !recent || workspace instanceof Set });
            if (locate) { if (validPathId(parsed?.header.id)) locate(parsed.header.id,parsed.header.cwd,fs.statSync(file).mtimeMs); continue; }
            if (!parsed || !validPathId(parsed.header.id)) continue;
            let lastActivity = 0;
            let title;
            for (const ev of parsed.events) {
              if (ev?.type === "session/title" && typeof ev.data?.title === "string" && ev.data.title.trim()) {
                title = ev.data.title.trim();
              }
              if (ev?.type === "user/message") {
                const msg = ev.data?.message ?? ev.data ?? {};
                const src = typeof msg.source === "string" ? msg.source : msg.source?.kind;
                if (src && src !== "human" && src !== "user") continue;
                const ts = parseTimestampMs(ev.time ?? ev.ts);
                if (ts !== undefined) lastActivity = Math.max(lastActivity, ts);
              } else if (ev?.type === "assistant/message") {
                const ts = parseTimestampMs(ev.time ?? ev.ts);
                if (ts !== undefined) lastActivity = Math.max(lastActivity, ts);
              }
            }
            const headerTs = parseTimestampMs(parsed.header.createdAt);
            const time = recent
              ? (lastActivity ? new Date(lastActivity).toISOString() : null)
              : (lastActivity ? new Date(lastActivity).toISOString() : (headerTs ? new Date(headerTs).toISOString() : null));
            add("dsh", file, {
              id: parsed.header.id,
              cwd: parsed.header.cwd,
              time,
              ...(title ? { title } : {}),
            }, before);
          } catch {
            counters.unreadable++;
          }
        }
      }
    }
  }
}

export function readDshSnapshot(item, workspace) {
  const stat = fs.statSync(item.file);
  const parsed = readDshLog(item.file, { headerOnly: false });
  if (!parsed || !within(workspace, parsed.header.cwd)) {
    throw new Error("Contains history from a different workspace.");
  }
  for (const ev of parsed.events) {
    if (ev?.type === "user/message") {
      const msg = ev.data?.message ?? ev.data ?? {};
      const src = typeof msg.source === "string" ? msg.source : msg.source?.kind;
      if (src && src !== "human" && src !== "user") continue;
      const text = stripInjectedEverosContext(extractText(msg.content));
      if (text && blocksReplay(text)) return null;
    }
  }
  const raw = sessionEventsToHistory(parsed.events);
  const scan = buildScanFromRaw(raw, {
    fileId: fileIdentity(stat.ino, parsed.firstLine),
    ino: stat.ino,
    baseTs: parseTimestampMs(parsed.header.createdAt) ?? parseTimestampMs(stat.mtimeMs),
    turnKey: "dsh-sync",
    agentId: "dsh",
  });
  scan.lastEntryIndex = parsed.events.at(-1)?.seq ?? scan.lastEntryIndex;
  return scan;
}

// ---------------------------------------------------------------------------
// Hermes Agent (~/.hermes/state.db & ~/.hermes/profiles/<name>/state.db)
// ---------------------------------------------------------------------------

function resolveHermesDbs(roots) {
  const out = [];
  const seen = new Set();
  const pushDb = candidate => {
    if (!candidate || !fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) return;
    const resolved = fs.realpathSync(candidate);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    out.push(resolved);
  };
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    if (fs.lstatSync(root, { throwIfNoEntry: false })?.isFile()) {
      pushDb(root);
      continue;
    }
    pushDb(path.join(root, "state.db"));
    for (const profileDir of directories(path.join(root, "profiles"))) {
      pushDb(path.join(profileDir, "state.db"));
    }
  }
  return out;
}

function loadHermesSessionsMap(db) {
  const cols = tableColumns(db, "sessions");
  const select = [
    "id",
    cols.has("source") ? "source" : "'' AS source",
    cols.has("session_key") ? "session_key" : "NULL AS session_key",
    cols.has("model_config") ? "model_config" : "NULL AS model_config",
    cols.has("parent_session_id") ? "parent_session_id" : "NULL AS parent_session_id",
    cols.has("started_at") ? "started_at" : "NULL AS started_at",
    cols.has("ended_at") ? "ended_at" : "NULL AS ended_at",
    cols.has("end_reason") ? "end_reason" : "NULL AS end_reason",
    cols.has("cwd") ? "cwd" : "NULL AS cwd",
    cols.has("title") ? "title" : "NULL AS title",
    cols.has("last_activity_at") ? "last_activity_at" : "NULL AS last_activity_at",
    cols.has("hidden") ? "hidden" : "0 AS hidden",
    cols.has("rewind_count") ? "rewind_count" : "0 AS rewind_count",
    cols.has("transcript_revision") ? "transcript_revision" : "0 AS transcript_revision",
  ];
  const rows = db.prepare(`SELECT ${select.join(", ")} FROM sessions`).all();
  const map = new Map();
  for (const row of rows) {
    map.set(row.id, { ...row, _cfg: parseJsonSafe(row.model_config, {}) || {} });
  }
  return map;
}

const HERMES_EXCLUDED_SOURCES = new Set(["tool", "cron", "flush"]);

function isHermesCompressionChild(child, parent) {
  if (!child || !parent || child.parent_session_id !== parent.id) return false;
  if (parent.end_reason !== "compression") return false;
  if (HERMES_EXCLUDED_SOURCES.has(child.source)) return false;
  const cfg = child._cfg;
  return cfg._branched_from !== parent.id
    && cfg._delegate_from !== parent.id
    && cfg._reset_from !== parent.id;
}

function isHermesBranchChild(child, parent) {
  if (!child || !child.parent_session_id) return false;
  if (child._cfg._branched_from) return true;
  return Boolean(parent && parent.end_reason === "branched"
    && Number(child.started_at ?? 0) >= Number(parent.ended_at ?? 0));
}

function isHermesResetChild(child, parent) {
  if (!child || !child.parent_session_id) return false;
  if (child._cfg._reset_from) return true;
  return Boolean(parent && HERMES_RESET_END_REASONS.has(parent.end_reason)
    && child.session_key && child.session_key === parent.session_key);
}

function isHermesDirectlyExcluded(row) {
  if (!row || Number(row.hidden) === 1) return true;
  if (HERMES_EXCLUDED_SOURCES.has(row.source)) return true;
  return Boolean(row._cfg._delegate_from || row._cfg._subagent_id);
}

function isHermesExcludedSession(row, sessionsById) {
  if (isHermesDirectlyExcluded(row)) return true;
  if (!row.parent_session_id) return false;
  // Propagate delegate/background exclusion through compression, branch, and
  // reset descendants so derived continuations of a subagent never leak.
  let cur = row;
  const seen = new Set([cur.id]);
  while (cur.parent_session_id) {
    const ancestor = sessionsById.get(cur.parent_session_id);
    if (!isHermesCompressionChild(cur, ancestor) && !isHermesBranchChild(cur, ancestor) && !isHermesResetChild(cur, ancestor)) {
      return true;
    }
    if (!ancestor) break;
    if (seen.has(ancestor.id)) return true;
    seen.add(ancestor.id);
    if (isHermesDirectlyExcluded(ancestor)) return true;
    cur = ancestor;
  }
  return false;
}

function hermesLineage(sessionsById, tipId) {
  const lineage = [];
  const seen = new Set();
  let cur = sessionsById.get(tipId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    lineage.push(cur.id);
    const parent = cur.parent_session_id ? sessionsById.get(cur.parent_session_id) : null;
    if (!isHermesCompressionChild(cur, parent)) break;
    cur = parent;
  }
  lineage.reverse();
  return lineage;
}

function hermesLineageCwds(sessionsById, lineage) {
  const cwds = [];
  for (const sid of lineage) {
    const cwd = sessionsById.get(sid)?.cwd;
    if (typeof cwd === "string" && cwd.trim()) cwds.push(cwd);
  }
  return cwds;
}

function hermesCompressionDescendants(sessionsById, rootId) {
  const childrenByParent = new Map();
  for (const s of sessionsById.values()) {
    if (!s.parent_session_id) continue;
    const parent = sessionsById.get(s.parent_session_id);
    if (!isHermesCompressionChild(s, parent)) continue;
    const list = childrenByParent.get(parent.id) ?? [];
    list.push(s.id);
    childrenByParent.set(parent.id, list);
  }
  const out = [];
  const seen = new Set([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const cur = queue.shift();
    for (const cid of (childrenByParent.get(cur) ?? []).sort()) {
      if (seen.has(cid)) continue;
      seen.add(cid);
      out.push(cid);
      queue.push(cid);
    }
  }
  return out;
}

function hermesPlaceholders(ids) {
  return ids.map(() => "?").join(", ");
}

function hermesAncestorUids(db, lineage, msgCols) {
  const ancestors = lineage.slice(0, -1);
  if (!ancestors.length || !msgCols.has("message_uid")) return new Set();
  const marks = hermesPlaceholders(ancestors);
  const rows = db.prepare(
    `SELECT DISTINCT message_uid FROM messages WHERE session_id IN (${marks}) AND message_uid IS NOT NULL AND trim(message_uid) != ''`,
  ).all(...ancestors);
  return new Set(rows.map(r => r.message_uid.trim()));
}

function hermesDescendantRewoundUids(db, descendants, msgCols) {
  if (!descendants.length || !msgCols.has("message_uid") || !msgCols.has("active")) return new Set();
  const marks = hermesPlaceholders(descendants);
  const compactedCond = msgCols.has("compacted") ? "AND coalesce(compacted, 0) = 0" : "";
  const rows = db.prepare(
    `SELECT DISTINCT message_uid FROM messages WHERE session_id IN (${marks}) AND active = 0 ${compactedCond} AND message_uid IS NOT NULL AND trim(message_uid) != ''`,
  ).all(...descendants);
  return new Set(rows.map(r => r.message_uid.trim()));
}

function hermesChainFromDb(dbPath, tipId) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const db = openSqliteReadOnly(dbPath);
  try {
    const sessionsById = loadHermesSessionsMap(db);
    if (!sessionsById.has(tipId)) return null;
    return {
      lineage: hermesLineage(sessionsById, tipId),
      descendants: hermesCompressionDescendants(sessionsById, tipId),
    };
  } finally {
    db.close();
  }
}

function hermesExclusionAncestry(row, sessionsById) {
  const chain = [];
  let cur = row;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push([
      cur.id,
      Number(cur.hidden ?? 0),
      cur.source ?? null,
      cur.parent_session_id ?? null,
      cur.end_reason ?? null,
      Boolean(cur._cfg?._delegate_from),
      Boolean(cur._cfg?._subagent_id),
      cur._cfg?._branched_from ?? null,
      cur._cfg?._reset_from ?? null,
      cur.session_key ?? null,
      cur.started_at ?? null,
      cur.ended_at ?? null,
    ]);
    if (!cur.parent_session_id) break;
    cur = sessionsById.get(cur.parent_session_id) ?? null;
  }
  return chain;
}

export function hermesStamp(item) {
  if (!item?.file || !fs.existsSync(item.file)) return "missing";
  const db = openSqliteReadOnly(item.file);
  try {
    const sessionsById = loadHermesSessionsMap(db);
    const self = sessionsById.get(item.id);
    if (!self) return "missing";
    if (isHermesExcludedSession(self, sessionsById)) return "excluded";
    const lineage = hermesLineage(sessionsById, item.id);
    const descendants = hermesCompressionDescendants(sessionsById, item.id);
    const exclusionAncestry = hermesExclusionAncestry(self, sessionsById);
    const allIds = [...lineage, ...descendants];
    const marks = hermesPlaceholders(allIds);
    const msgCols = tableColumns(db, "messages");
    const activeExpr = msgCols.has("active") ? "active" : "1";
    const activeStats = db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS m FROM messages WHERE session_id IN (${marks}) AND ${activeExpr} = 1`,
    ).get(...allIds);
    const inactiveStats = msgCols.has("active")
      ? db.prepare(`SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS m FROM messages WHERE session_id IN (${marks}) AND ${activeExpr} = 0`).get(...allIds)
      : { n: 0, m: 0 };
    const raw = JSON.stringify([
      lineage,
      descendants,
      exclusionAncestry,
      self.end_reason ?? null,
      Number(self.transcript_revision ?? 0),
      Number(self.rewind_count ?? 0),
      activeStats.n,
      activeStats.m,
      inactiveStats.n,
      inactiveStats.m,
    ]);
    return "hermes:" + createHash("sha256").update(raw).digest("hex");
  } finally {
    db.close();
  }
}

export function hermesMtime(item) {
  const db = openSqliteReadOnly(item.file);
  try {
    const sessionsById = loadHermesSessionsMap(db);
    const s = sessionsById.get(item.id);
    if (!s) throw new Error("Hermes session is no longer available.");
    let latest = 0;
    for (const v of [s.last_activity_at, s.ended_at, s.started_at]) {
      const ts = parseTimestampMs(v);
      if (ts !== undefined) latest = Math.max(latest, ts);
    }
    const row = db.prepare("SELECT MAX(timestamp) AS t FROM messages WHERE session_id = ?").get(item.id);
    const msgTs = parseTimestampMs(row?.t);
    if (msgTs !== undefined) latest = Math.max(latest, msgTs);
    return latest;
  } finally {
    db.close();
  }
}

export function discoverHermes(roots, workspace, add, warnings, recent = false, locate) {
  for (const dbPath of resolveHermesDbs(roots)) {
    let db;
    try {
      db = openSqliteReadOnly(dbPath);
    } catch {
      warnings.push("Cannot read a Hermes database. Check permissions and Node.js SQLite support.");
      continue;
    }
    try {
      if (!hasTable(db, "sessions") || !hasTable(db, "messages")) continue;
      const sessionsById = loadHermesSessionsMap(db);
      const msgCols = tableColumns(db, "messages");
      const activeSelect = msgCols.has("active") ? "active" : "1 AS active";
      const compactedSelect = msgCols.has("compacted") ? "compacted" : "0 AS compacted";
      const summarySelect = msgCols.has("_compressed_summary") ? "_compressed_summary" : "0 AS _compressed_summary";
      const uidSelect = msgCols.has("message_uid") ? "message_uid" : "NULL AS message_uid";
      const rowQuery = db.prepare(
        `SELECT id, role, timestamp, ${activeSelect}, ${compactedSelect}, ${summarySelect}, ${uidSelect},
                length(coalesce(CAST(content AS BLOB), X'')) + length(coalesce(tool_calls, '')) AS bytes
           FROM messages
          WHERE session_id = ?`,
      );

      for (const seg of sessionsById.values()) {
        if (!validDbId(seg.id)) continue;
        if (isHermesExcludedSession(seg, sessionsById)) continue;
        const lineage = hermesLineage(sessionsById, seg.id);
        const cwds = hermesLineageCwds(sessionsById, lineage);
        if (locate) {
          const last = db.prepare("SELECT MAX(timestamp) AS last FROM messages WHERE session_id=?").get(seg.id).last;
          for (const dir of cwds) locate(seg.id, dir, parseTimestampMs(last ?? seg.last_activity_at ?? seg.started_at));
          continue;
        }
        if (!cwds.length || !cwds.every(d => within(workspace, d))) continue;
        const cwd = cwds.at(-1);
        const descendants = hermesCompressionDescendants(sessionsById, seg.id);
        const ancestorUids = hermesAncestorUids(db, lineage, msgCols);
        const rewoundDescUids = hermesDescendantRewoundUids(db, descendants, msgCols);

        const segRows = rowQuery.all(seg.id);
        const lastIdxByUid = new Map();
        for (let i = 0; i < segRows.length; i += 1) {
          const uid = typeof segRows[i].message_uid === "string" && segRows[i].message_uid.trim() ? segRows[i].message_uid.trim() : null;
          if (uid) lastIdxByUid.set(uid, i);
        }
        let convCount = 0;
        let lastActivity = 0;
        let bytes = 0;
        for (let i = 0; i < segRows.length; i += 1) {
          const r = segRows[i];
          const uid = typeof r.message_uid === "string" && r.message_uid.trim() ? r.message_uid.trim() : null;
          if (uid && lastIdxByUid.get(uid) !== i) continue;
          if (Number(r.active) === 0 && Number(r.compacted) === 0) continue;
          if (uid && (ancestorUids.has(uid) || rewoundDescUids.has(uid))) continue;
          bytes += Number(r.bytes ?? 0);
          if (Number(r._compressed_summary) === 1) continue;
          const role = String(r.role ?? "").toLowerCase();
          if (role === "user" || role === "assistant") {
            convCount += 1;
            const ts = parseTimestampMs(r.timestamp);
            if (ts !== undefined) lastActivity = Math.max(lastActivity, ts);
          }
        }
        if (convCount === 0) continue;

        let mtime = lastActivity;
        for (const v of [seg.last_activity_at, seg.ended_at, seg.started_at]) {
          const ts = parseTimestampMs(v);
          if (ts !== undefined) mtime = Math.max(mtime, ts);
        }
        const before = hermesStamp({ file: dbPath, id: seg.id });
        const time = recent
          ? (lastActivity ? new Date(lastActivity).toISOString() : null)
          : new Date(lastActivity || mtime).toISOString();
        add("hermes", dbPath, {
          id: seg.id,
          cwd,
          lineage,
          time,
          mtime,
          size: bytes,
          ...(seg.title ? { title: seg.title } : {}),
        }, before);
      }
    } catch {
      warnings.push("Cannot read a Hermes database. Check permissions and Node.js SQLite support.");
    } finally {
      db.close();
    }
  }
}

function decodeHermesContentBlob(raw) {
  if (raw === null || raw === undefined) return "";
  const str = raw instanceof Uint8Array || Buffer.isBuffer(raw)
    ? Buffer.from(raw).toString("utf8")
    : String(raw);
  // Upstream Hermes prefixes structured JSON content arrays with "\x00json:" in TEXT columns;
  // plain text strings (even starting with "[") stay verbatim strings.
  if (str.startsWith("\x00json:")) {
    let parsed;
    try { parsed = JSON.parse(str.slice(6)); }
    catch { throw new Error("Malformed Hermes structured message content."); }
    if (Array.isArray(parsed) || typeof parsed === "string") return parsed;
    throw new Error("Malformed Hermes structured message content.");
  }
  return str;
}

export function readHermesSnapshot(item, workspace) {
  const db = openSqliteReadOnly(item.file);
  try {
    const sessionsById = loadHermesSessionsMap(db);
    const self = sessionsById.get(item.id);
    if (!self) throw new Error("Hermes session is no longer available.");
    if (isHermesExcludedSession(self, sessionsById)) {
      throw new Error("Hermes session is excluded from history import.");
    }
    const lineage = hermesLineage(sessionsById, item.id);
    const descendants = hermesCompressionDescendants(sessionsById, item.id);
    const cwds = hermesLineageCwds(sessionsById, lineage);
    if (!cwds.length || !cwds.every(d => within(workspace, d))) {
      throw new Error("Contains history from a different workspace.");
    }
    const chainIds = [...lineage, ...descendants];
    const chainMarks = hermesPlaceholders(chainIds);
    const msgCols = tableColumns(db, "messages");
    // Read TEXT as BLOB so Node SQLite never truncates at Hermes's leading NUL byte ("\x00json:").
    const contentExpr = "CASE WHEN typeof(content) = 'text' THEN CAST(content AS BLOB) ELSE content END AS content_blob";

    // Fail-closed: scan every user message across the full compression chain (including rewound rows) for /off.
    const allUsers = db.prepare(
      `SELECT ${contentExpr} FROM messages WHERE session_id IN (${chainMarks}) AND lower(role) = 'user'`,
    ).all(...chainIds);
    for (const row of allUsers) {
      const text = stripHermesInjected(extractText(decodeHermesContentBlob(row.content_blob)));
      if (text && blocksReplay(text)) return null;
    }

    const ancestorUids = hermesAncestorUids(db, lineage, msgCols);
    const rewoundDescUids = hermesDescendantRewoundUids(db, descendants, msgCols);

    const select = [
      "id",
      "session_id",
      "role",
      contentExpr,
      msgCols.has("tool_call_id") ? "tool_call_id" : "NULL AS tool_call_id",
      msgCols.has("tool_calls") ? "tool_calls" : "NULL AS tool_calls",
      "timestamp",
      msgCols.has("_compressed_summary") ? "_compressed_summary" : "0 AS _compressed_summary",
      msgCols.has("active") ? "active" : "1 AS active",
      msgCols.has("compacted") ? "compacted" : "0 AS compacted",
      msgCols.has("display_order") ? "display_order" : "NULL AS display_order",
      msgCols.has("message_uid") ? "message_uid" : "NULL AS message_uid",
    ];
    // Load all rows of this segment BEFORE visibility filtering so a rewound row
    // (active=0, compacted=0) supersedes an earlier copy with the same message_uid.
    const rows = db.prepare(
      `SELECT ${select.join(", ")} FROM messages WHERE session_id = ?`,
    ).all(item.id);

    rows.sort((a, b) => {
      const da = a.display_order ?? a.id;
      const dbOrd = b.display_order ?? b.id;
      return da !== dbOrd ? da - dbOrd : a.id - b.id;
    });

    const lastIdxByUid = new Map();
    for (let i = 0; i < rows.length; i += 1) {
      const uid = typeof rows[i].message_uid === "string" && rows[i].message_uid.trim() ? rows[i].message_uid.trim() : null;
      if (uid) lastIdxByUid.set(uid, i);
    }

    const raw = [];
    const hermesHostIds = Object.create(null);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const uid = typeof row.message_uid === "string" && row.message_uid.trim() ? row.message_uid.trim() : null;
      if (uid && lastIdxByUid.get(uid) !== i) continue;
      if (Number(row.active) === 0 && Number(row.compacted) === 0) continue;
      if (uid && (ancestorUids.has(uid) || rewoundDescUids.has(uid))) continue;
      const hostId = uid ?? String(row.id);
      const ts = parseTimestampMs(row.timestamp);
      const decoded = decodeHermesContentBlob(row.content_blob);
      if (Number(row._compressed_summary) === 1) {
        raw.push({ role: "compaction", id: uid ?? `hermes_r${row.id}`, ts, summary: extractText(decoded), entryIndex: i });
        continue;
      }
      const tempId = `hmsg_${i}`;
      const role = String(row.role ?? "").toLowerCase();
      if (role === "user") {
        const text = stripHermesInjected(extractText(decoded));
        if (text) {
          hermesHostIds[tempId] = hostId;
          raw.push({ role: "user", content: text, id: tempId, turnId: tempId, ts, entryIndex: i });
        }
      } else if (role === "assistant") {
        const calls = parseJsonSafe(row.tool_calls);
        hermesHostIds[tempId] = hostId;
        raw.push({
          role: "assistant",
          content: decoded,
          ...(Array.isArray(calls) ? { toolCalls: calls } : {}),
          id: tempId,
          ts,
          entryIndex: i,
        });
      } else if (role === "tool") {
        hermesHostIds[tempId] = hostId;
        raw.push({
          role: "tool",
          content: decoded,
          toolCallId: row.tool_call_id,
          id: tempId,
          ts,
          entryIndex: i,
        });
      }
    }
    const baseTs = parseTimestampMs(sessionsById.get(item.id)?.started_at);
    const scan = buildScanFromRaw(raw, {
      fileId: `hermes:${item.id}`,
      baseTs,
      turnKey: "hermes-history",
      agentId: "hermes",
    });
    scan.hermesHostIds = hermesHostIds;
    scan.hostSessionId = item.id;
    return scan;
  } finally {
    db.close();
  }
}

/**
 * Inspect Hermes Python plugin's `hermes-session-state/<sha256(sid)>.json` files
 * across the session's compression lineage and descendants so offline history
 * import honors `/everos:off`, `/everos:personal`, rotation, aliases, and bindings.
 */
export function readHermesControlState(item, config, allowProject) {
  let lineage = Array.isArray(item.lineage) && item.lineage.length ? item.lineage : [item.id];
  let descendants = [];
  if (item?.file) {
    try {
      const chain = hermesChainFromDb(item.file, item.id);
      if (!chain) return { blocked: "Hermes session is no longer available" };
      lineage = chain.lineage;
      descendants = chain.descendants;
    } catch {
      return { blocked: "unreadable Hermes database" };
    }
  }
  const allChainIds = [...new Set([...lineage, ...descendants])];
  const explicitCfg = [config?.clientConfig, process.env.EVEROS_AUTH__CLIENT_CONFIG].filter(Boolean);
  const cfgCandidates = explicitCfg.length
    ? explicitCfg
    : [path.join(os.homedir(), ".config", "everos2", "client.json")];
  const baseDirs = new Set();
  for (const cfgFile of cfgCandidates) {
    const dir = path.dirname(cfgFile);
    baseDirs.add(dir);
    if (path.basename(path.dirname(dir)) === "assistants") {
      baseDirs.add(path.dirname(path.dirname(dir)));
    }
  }
  const stateDirs = new Set();
  for (const base of baseDirs) {
    stateDirs.add(path.join(base, "hermes-session-state"));
    stateDirs.add(path.join(base, "assistants", "hermes", "hermes-session-state"));
  }
  const hermesConn = config?.url && config?.key
    ? createHash("sha256").update(JSON.stringify([config.url, config.key])).digest("hex")
    : null;
  const evidence = [];
  const fingerprints = [descendants];

  for (const stateDir of stateDirs) {
    if (!fs.existsSync(stateDir)) continue;
    for (const sid of allChainIds) {
      const file = path.join(stateDir, createHash("sha256").update(String(sid)).digest("hex") + ".json");
      if (!fs.existsSync(file)) continue;
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); }
      catch { return { blocked: "unreadable privacy state" }; }
      const valid = isPlainObject(parsed)
        && parsed.version === 1
        && typeof parsed.upload === "boolean"
        && Number.isInteger(parsed.privacy_gen) && parsed.privacy_gen >= 0
        && ["auto", "personal", "project"].includes(parsed.destination)
        && isPlainObject(parsed.sent)
        && isPlainObject(parsed.pending)
        && (parsed.aliases === undefined || isPlainObject(parsed.aliases))
        && typeof parsed.connection === "string"
        && typeof parsed.engine_id === "string";
      if (!valid) return { blocked: "unreadable privacy state" };
      evidence.push({
        id: sid, uploading: parsed.upload, privateGap: Boolean(parsed.resume_at || parsed.off_sealed ||
          parsed.recording_pause || parsed.target_paused || parsed.rebaseline),
        ...(Object.hasOwn(parsed, "initial_project") && { initialProject: parsed.initial_project }),
        sameConnection: Boolean(hermesConn && parsed.connection === hermesConn && !parsed.connection_since),
        destination: parsed.destination, project: parsed.project_id, reconciled: parsed.history_reconciled === true,
        engineId: parsed.engine_id,
        aliases: parsed.aliases && Object.fromEntries(Object.entries(parsed.aliases)
          .filter(([, value]) => typeof value === "string" && value)),
      });
      fingerprints.push([
        sid, parsed.upload, parsed.privacy_gen, parsed.destination,
        parsed.project_id ?? null, Boolean(parsed.resume_at), Boolean(parsed.off_sealed),
        Boolean(parsed.history_reconciled), parsed.connection, parsed.engine_id, parsed.aliases ?? null,
        ...(Object.hasOwn(parsed, "initial_project") ? ["initial_project", parsed.initial_project] : []),
        ...(parsed.deleted_at ? ["deleted_at", parsed.deleted_at] : []),
      ]);
    }
  }
  const result = resolveLineage(item.id, lineage, evidence, allowProject);
  if (result.blocked) return result;
  const controlStamp = createHash("sha256").update(JSON.stringify(fingerprints)).digest("hex");
  return { ...result, controlStamp, lineage, descendants };
}

// ---------------------------------------------------------------------------
// Cursor CLI minimal (~/.cursor/chats/<hash>/<uuid>/meta.json + agent-transcripts/<uuid>.jsonl)
// ---------------------------------------------------------------------------

export function cursorStamp(item) {
  const main = fileStamp(item.file);
  return item.metaFile ? `${main}+${fileStamp(item.metaFile)}` : main;
}

export function cursorMtime(item) {
  const main = fs.statSync(item.file).mtimeMs;
  if (!item.metaFile) return main;
  return Math.max(main, fs.statSync(item.metaFile).mtimeMs);
}

export function discoverCursor(roots, workspace, add, warnings, counters, recent = false, locate) {
  let warned = false;
  const noteBoundary = () => {
    if (!warned) {
      warned = true;
      warnings.push(CURSOR_BOUNDARY_WARNING);
    }
  };
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    const transcriptsById = new Map();
    const projectsDir = path.join(root, "projects");
    for (const proj of directories(projectsDir)) {
      const trRoot = path.join(proj, "agent-transcripts");
      if (!fs.existsSync(trRoot)) continue;
      for (const entry of fs.readdirSync(trRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && validPathId(entry.name)) {
          const candidate = path.join(trRoot, entry.name, `${entry.name}.jsonl`);
          if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) {
            transcriptsById.set(entry.name, candidate);
          }
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          const id = path.basename(entry.name, ".jsonl");
          if (validPathId(id)) transcriptsById.set(id, path.join(trRoot, entry.name));
        }
      }
    }

    const matchedIds = new Set();
    const chatsDir = path.join(root, "chats");
    for (const hashDir of directories(chatsDir)) {
      for (const sessDir of directories(hashDir)) {
        const uuid = path.basename(sessDir);
        if (!validPathId(uuid)) continue;
        const metaFile = path.join(sessDir, "meta.json");
        if (!fs.lstatSync(metaFile, { throwIfNoEntry: false })?.isFile()) continue;
        try {
          const meta = parseJsonSafe(fs.readFileSync(metaFile, "utf8"));
          if (!meta || typeof meta.cwd !== "string" || (!locate && !within(workspace, meta.cwd))) continue;
          if (meta.hasConversation === false) continue;
          if (
            meta.isSubagent === true || meta.is_subagent === true
            || Boolean(meta.parentSessionId || meta.parent_session_id || meta.parentConversationId || meta.parent_conversation_id)
          ) continue;
          const file = transcriptsById.get(uuid);
          if (!file) continue;
          matchedIds.add(uuid);
          const ts = parseTimestampMs(meta.updatedAtMs ?? meta.createdAtMs);
          if (locate) { locate(uuid,meta.cwd,ts ?? fs.statSync(file).mtimeMs); continue; }
          const before = cursorStamp({ file, metaFile });
          const mtime = cursorMtime({ file, metaFile });
          const time = recent
            ? (ts !== undefined ? new Date(ts).toISOString() : null)
            : new Date(ts ?? mtime).toISOString();
          add("cursor", file, {
            id: uuid,
            cwd: meta.cwd,
            metaFile,
            time,
            mtime,
          }, before);
          noteBoundary();
        } catch {
          counters.unreadable++;
        }
      }
    }
    if (transcriptsById.size > matchedIds.size) noteBoundary();
  }
}

export async function readCursorSnapshot(item, workspace) {
  if (item.metaFile) {
    const meta = parseJsonSafe(fs.readFileSync(item.metaFile, "utf8"));
    if (!meta || typeof meta.cwd !== "string" || !within(workspace, meta.cwd)) {
      throw new Error("Contains history from a different workspace.");
    }
    if (
      meta.isSubagent === true || meta.is_subagent === true
      || Boolean(meta.parentSessionId || meta.parent_session_id || meta.parentConversationId || meta.parent_conversation_id)
    ) {
      throw new Error("Cursor subagent session is excluded from history import.");
    }
  }
  const rows = parseJsonlLines(fs.readFileSync(item.file, "utf8"));
  for (const row of rows) {
    const msg = row?.message && typeof row.message === "object" ? row.message : row;
    const role = String(row?.role ?? msg?.role ?? "").toLowerCase();
    if (role !== "user") continue;
    const rawContent = msg?.content ?? row?.content ?? msg?.text ?? row?.text ?? "";
    const text = stripInjectedEverosContext(extractCursorUserQuery(rawContent));
    if (text && blocksReplay(text)) return null;
  }
  return cursorScanCompactions(item.file);
}
