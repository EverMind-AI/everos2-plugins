/** Discover primary host sessions from their recorded workspace, never from chat text. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import zlib from "node:zlib";
import { workBuddyMetadata } from "./workbuddy.mjs";
import { discoverQwen, qwenMtime, qwenStamp } from "./qwenwork.mjs";
import {
  cursorMtime,
  cursorStamp,
  discoverCursor,
  discoverDsh,
  discoverHermes,
  discoverOpenCode,
  discoverPi,
  fileStamp,
  hermesMtime,
  hermesStamp,
  opencodeMtime,
  opencodeStamp,
  validDbId,
  validPathId,
  within,
} from "./sources.mjs";

export { within };

export function printable(value) {
  return stripVTControlCharacters(String(value)).replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

const home = os.homedir();
export const hosts = {
  "claude-code": process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
  codex: process.env.CODEX_HOME || path.join(home, ".codex"),
  antigravity: path.join(home, ".gemini", "antigravity-cli"),
  pi: process.env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent"),
  opencode: process.env.OPENCODE_DB || (process.env.OPENCODE_DATA
    ? process.env.OPENCODE_DATA
    : path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode")),
  dsh: process.env.DSH_HOME || path.join(home, ".dsh"),
  hermes: process.env.HERMES_HOME || path.join(home, ".hermes"),
  cursor: path.join(home, ".cursor"),
  qwenwork: path.join(home, ".qwenworkcn"),
  workbuddy: process.env.WORKBUDDY_CONFIG_DIR || path.join(home, ".workbuddy-ai"),
};

function directories(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory())
    .map(d => path.join(root, d.name));
}

function* logFiles(root, codex) {
  if (!fs.existsSync(root)) return;
  for (const f of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, f.name);
    if (f.isDirectory() && codex) yield* logFiles(file, true);
    if (f.isFile() && (codex ? /^rollout-.*\.jsonl(?:\.zst)?$/ : /\.jsonl$/).test(f.name)) yield file;
  }
}

// Stop decoding as soon as the session header is available. No decompressed
// history is written to disk, even if the user cancels the selection.
export async function* rows(file, onFirstLine) {
  const input = fs.createReadStream(file, { highWaterMark: 16384 });
  const stream = file.endsWith(".zst") ? input.pipe(zlib.createZstdDecompress()) : input;
  if (input !== stream) input.on("error", error => stream.destroy(error));
  const tail = [];
  function decode(line) {
    if (onFirstLine) {
      onFirstLine(line.trim());
      onFirstLine = null;
    }
    try { return JSON.parse(line); }
    catch { throw new Error("Malformed JSONL. No messages sent from this transcript."); }
  }
  try {
    stream.setEncoding("utf8");
    for await (const chunk of stream) {
      const lines = chunk.split("\n");
      if (lines.length > 1 && tail.length) {
        lines[0] = tail.join("") + lines[0];
        tail.length = 0;
      }
      tail.push(lines.pop());
      for (const line of lines) if (line.trim()) yield decode(line);
    }
    const last = tail.join("");
    if (last.trim()) yield decode(last);
  } finally {
    stream.destroy();
    input.destroy();
  }
}

async function metadata(host, file, recent = false) {
  let found;
  let last = 0;
  for await (const row of rows(file)) {
    const conversational = host === "codex"
      ? (row.type === "response_item" && row.payload?.type === "message" && ["user", "assistant"].includes(row.payload?.role)) ||
        (row.type === "event_msg" && ["user_message", "agent_message"].includes(row.payload?.type))
      : !row.isSidechain && ["user", "assistant"].includes(row.type);
    if (recent && conversational) {
      const activity = Date.parse(row.timestamp ?? row.payload?.timestamp);
      if (Number.isFinite(activity)) last = Math.max(last, activity);
    }
    if (found) continue;
    if (host === "codex") {
      if (row.type !== "session_meta") return null;
      const p = row.payload;
      if (p.source?.subagent || p.source === "subagent" || p.thread_source === "subagent") return null;
      found = { id: p.id ?? p.session_id, cwd: p.cwd, time: p.timestamp ?? row.timestamp };
      if (!recent) return found;
      continue;
    }
    if (row.isSidechain || !row.cwd || !row.sessionId) continue;
    if (row.sessionId !== path.basename(file, ".jsonl")) continue;
    found = { id: row.sessionId, cwd: row.cwd, time: row.timestamp };
    if (!recent) return found;
  }
  return found ? { ...found, time: last ? new Date(last).toISOString() : null } : null;
}

function agyCatalog(root, workspace, add, missing, recent, agentReview) {
  const dbPath = path.join(root, "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return;
  const { DatabaseSync } = process.getBuiltinModule?.("node:sqlite") ?? {};
  if (!DatabaseSync) throw new Error("SQLite unavailable");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const snippet = agentReview && db.prepare("PRAGMA table_info(conversation_summaries)").all()
      .some(col => col.name === "preview") ? ", CASE WHEN length(preview) <= 512 THEN preview END AS snippet" : "";
    const query = db.prepare(
      "SELECT conversation_id, workspace_uris, last_modified_time, title" + snippet + " FROM conversation_summaries " +
      "WHERE coalesce(parent_conversation_id, '') = ''",
    );
    for (const row of query.iterate()) {
      const id = row.conversation_id;
      if (!validPathId(id)) continue;
      let dirs;
      try {
        dirs = JSON.parse(row.workspace_uris).map(uri => fileURLToPath(uri));
      } catch { continue; }
      if (!dirs.length || !(recent ? dirs.some(dir => within(workspace, dir)) : dirs.every(dir => within(workspace, dir)))) continue;
      const log = path.join(root, "brain", id, ".system_generated", "logs");
      const file = ["transcript.jsonl", "transcript_full.jsonl"].map(name => path.join(log, name))
        .find(f => fs.lstatSync(f, { throwIfNoEntry: false })?.isFile());
      if (file) add("antigravity", file, { id, cwd: dirs.find(dir => within(workspace, dir)), workspaces: dirs, time: row.last_modified_time, title: row.title,
        ...(typeof row.snippet === "string" ? { snippet: row.snippet } : {}) });
      else missing.add("antigravity:" + id);
    }
  } finally { db.close(); }
}

/**
 * Snapshot identity for either a raw transcript path (backwards compatible) or
 * a discovered session item (using session-scoped state for single-DB hosts).
 */
export function stamp(target) {
  if (target && typeof target === "object") {
    if (target.host === "qwenwork") return qwenStamp(target);
    if (target.host === "opencode") return opencodeStamp(target);
    if (target.host === "hermes") return hermesStamp(target);
    if (target.host === "cursor") return cursorStamp(target);
    return stamp(target.file);
  }
  const file = target;
  const full = path.join(path.dirname(file), "transcript_full.jsonl");
  return fileStamp(file) + (path.basename(file) === "transcript.jsonl" ? "+" + fileStamp(full) : "");
}

/** Last modification timestamp (ms) scoped to the session itself, never sibling sessions in a shared DB. */
export function activityMtime(item) {
  if (item.host === "qwenwork") return qwenMtime(item);
  if (item.host === "opencode") return opencodeMtime(item);
  if (item.host === "hermes") return hermesMtime(item);
  if (item.host === "cursor") return cursorMtime(item);
  return fs.statSync(item.file).mtimeMs;
}

function asArray(value) {
  return Array.isArray(value) ? value.filter(Boolean) : (value ? [value] : []);
}

export async function discover(workspace, selectedHosts, { recent = false, sourceRoots = hosts, agentReview = false } = {}) {
  const found = new Map();
  const missing = new Set();
  const warnings = [];
  const counters = { unreadable: 0, compressed: 0 };

  function add(host, file, meta, before) {
    const idOk = host === "opencode" || host === "hermes" ? validDbId(meta?.id) : validPathId(meta?.id);
    if (!meta || !idOk || !within(workspace, meta.cwd)) return;
    const key = host + ":" + meta.id;
    const stat = fs.statSync(file);
    const size = Number.isFinite(meta.size) ? meta.size : stat.size;
    const mtimeMs = Number.isFinite(meta.mtime) ? meta.mtime : stat.mtimeMs;
    const snapshotStamp = before ?? stamp({ ...meta, host, file });
    const previous = found.get(key);
    const prevCompressed = previous && (previous.file.endsWith(".zst") || previous.file.endsWith(".zstd"));
    if (previous && (previous.mtime > mtimeMs || (previous.mtime === mtimeMs && !prevCompressed))) return;
    const activity = Date.parse(meta.time);
    found.set(key, {
      ...meta, host, file, key, stamp: snapshotStamp, size, mtime: mtimeMs,
      time: Number.isFinite(activity) ? activity : recent ? null : mtimeMs,
      ...(recent && !Number.isFinite(activity) ? { time_unknown: true } : {}),
    });
  }

  for (const host of selectedHosts) {
    if (host === "antigravity") {
      const profiles = sourceRoots === hosts ? directories(path.join(home, ".amux", "agy-accounts", "profiles")) : [];
      const roots = [sourceRoots.antigravity,
        ...(recent && sourceRoots === hosts ? [path.join(home, ".gemini", "antigravity")] : []),
        ...profiles.map(p => path.join(p, "antigravity-cli"))].flat().filter(Boolean);
      const seen = new Set();
      for (const root of roots) {
        if (!fs.existsSync(root)) continue;
        const resolved = fs.realpathSync(root);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        try { agyCatalog(root, workspace, add, missing, recent, agentReview); }
        catch { warnings.push("Cannot read an Antigravity index. Check permissions and Node.js SQLite support."); }
      }
      continue;
    }
    if (host === "qwenwork") {
      if (sourceRoots.qwenwork) discoverQwen(sourceRoots.qwenwork, workspace, add, warnings, counters);
      continue;
    }
    if (host === "pi") {
      const roots = [
        ...asArray(sourceRoots.pi),
        ...(sourceRoots === hosts && process.env.PI_CODING_AGENT_SESSION_DIR ? [process.env.PI_CODING_AGENT_SESSION_DIR] : []),
      ];
      if (roots.length) discoverPi(roots, workspace, add, counters, recent);
      continue;
    }
    if (host === "opencode") {
      const roots = asArray(sourceRoots.opencode);
      if (roots.length) discoverOpenCode(roots, workspace, add, warnings, recent);
      continue;
    }
    if (host === "dsh") {
      const roots = asArray(sourceRoots.dsh);
      if (roots.length) discoverDsh(roots, workspace, add, counters, recent);
      continue;
    }
    if (host === "hermes") {
      const roots = asArray(sourceRoots.hermes);
      if (roots.length) discoverHermes(roots, workspace, add, warnings, recent);
      continue;
    }
    if (host === "cursor") {
      const roots = asArray(sourceRoots.cursor);
      if (roots.length) discoverCursor(roots, workspace, add, warnings, counters, recent);
      continue;
    }
    const codex = host === "codex";
    if (!sourceRoots[host]) continue;
    const roots = codex ? ["sessions", "archived_sessions"].map(d => path.join(sourceRoots.codex, d))
      : directories(path.join(sourceRoots[host], "projects"));
    for (const root of roots) {
      for (const file of logFiles(root, codex)) {
        if (file.endsWith(".zst") && !zlib.createZstdDecompress) {
          counters.compressed++;
          continue;
        }
        try {
          const before = stamp(file);
          const meta = host === "workbuddy"
            ? await workBuddyMetadata(file, workspace, rows(file))
            : await metadata(host, file, recent);
          add(host, file, meta, before);
        } catch { counters.unreadable++; }
      }
    }
    const titles = path.join(sourceRoots.codex ?? "", "session_index.jsonl");
    if (codex && fs.existsSync(titles)) {
      try {
        for await (const row of rows(titles)) {
          const item = found.get("codex:" + row.id);
          if (item) item.title = row.thread_name;
        }
      } catch { warnings.push("Some Codex titles are unavailable."); }
    }
  }
  for (const key of found.keys()) missing.delete(key);
  if (missing.size) warnings.push("Antigravity sessions in this workspace without a local transcript: " + missing.size);
  if (counters.compressed) warnings.push("Compressed logs skipped without Zstandard support: " + counters.compressed + ". Use Node.js 24+.");
  if (counters.unreadable) warnings.push("Unreadable local logs across all workspaces: " + counters.unreadable);
  // Optional local labels only. This cache never grants workspace membership,
  // chooses a transcript path or changes the ID that the host gave us.
  const names = path.join(home, ".amux", "native-session-index.json");
  if (process.stdout.isTTY && fs.existsSync(names)) {
    try {
      for (const row of JSON.parse(fs.readFileSync(names, "utf8")).records) {
        const host = row.agent === "claude" ? "claude-code" : row.agent;
        const item = found.get(host + ":" + row.nativeSessionId);
        if (item && item.cwd === row.cwd && row.titleResolved && !item.title) item.title = row.fallbackTitle;
      }
    } catch { /* titles are optional */ }
  }
  const items = [...found.values()].sort((a, b) => b.time - a.time || a.key.localeCompare(b.key));
  return { items, warnings };
}
