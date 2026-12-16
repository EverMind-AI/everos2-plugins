/** Discover primary host sessions from their recorded workspace, never from chat text. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import zlib from "node:zlib";

export function printable(value) {
  return stripVTControlCharacters(String(value)).replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

const home = os.homedir();
export const hosts = {
  "claude-code": process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
  codex: process.env.CODEX_HOME || path.join(home, ".codex"),
  antigravity: path.join(home, ".gemini", "antigravity-cli"),
};

export function within(root, dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return false;
  const target = fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
  const rel = path.relative(root, target);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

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

async function metadata(host, file) {
  for await (const row of rows(file)) {
    if (host === "codex") {
      if (row.type !== "session_meta") return null;
      const p = row.payload;
      if (p.source?.subagent || p.source === "subagent" || p.thread_source === "subagent") return null;
      return { id: p.id ?? p.session_id, cwd: p.cwd, time: p.timestamp ?? row.timestamp };
    }
    if (row.isSidechain || !row.cwd || !row.sessionId) continue;
    if (row.sessionId !== path.basename(file, ".jsonl")) continue;
    return { id: row.sessionId, cwd: row.cwd, time: row.timestamp };
  }
  return null;
}

function agyCatalog(root, workspace, add, missing) {
  const dbPath = path.join(root, "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return;
  const { DatabaseSync } = process.getBuiltinModule?.("node:sqlite") ?? {};
  if (!DatabaseSync) throw new Error("SQLite unavailable");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const query = db.prepare(
      "SELECT conversation_id, workspace_uris, last_modified_time, title FROM conversation_summaries " +
      "WHERE coalesce(parent_conversation_id, '') = ''",
    );
    for (const row of query.iterate()) {
      const id = row.conversation_id;
      if (!validId(id)) continue;
      let dirs;
      try {
        dirs = JSON.parse(row.workspace_uris).map(uri => fileURLToPath(uri));
      } catch { continue; }
      if (!dirs.length || !dirs.every(dir => within(workspace, dir))) continue;
      const log = path.join(root, "brain", id, ".system_generated", "logs");
      const file = ["transcript.jsonl", "transcript_full.jsonl"].map(name => path.join(log, name))
        .find(f => fs.lstatSync(f, { throwIfNoEntry: false })?.isFile());
      if (file) add("antigravity", file, { id, cwd: dirs[0], time: row.last_modified_time, title: row.title });
      else missing.add("antigravity:" + id);
    }
  } finally { db.close(); }
}

function validId(value) {
  return typeof value === "string" && /^[\w-]{1,64}$/.test(value);
}

export function stamp(file) {
  const check = name => {
    const stat = fs.lstatSync(name, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (!stat.isFile()) throw new Error("Expected a regular transcript");
    return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
  };
  const full = path.join(path.dirname(file), "transcript_full.jsonl");
  return check(file) + (path.basename(file) === "transcript.jsonl" ? "+" + check(full) : "");
}

export async function discover(workspace, selectedHosts) {
  const found = new Map();
  const missing = new Set();
  const warnings = [];
  let unreadable = 0;
  let compressed = 0;
  function add(host, file, meta, before = stamp(file)) {
    if (!meta || !validId(meta.id) || !within(workspace, meta.cwd)) return;
    const key = host + ":" + meta.id;
    const { size, mtimeMs } = fs.statSync(file);
    const previous = found.get(key);
    if (previous && (previous.mtime > mtimeMs || (previous.mtime === mtimeMs && !previous.file.endsWith(".zst")))) return;
    found.set(key, {
      ...meta, host, file, key, stamp: before, size, mtime: mtimeMs,
      time: Date.parse(meta.time) || mtimeMs,
    });
  }
  for (const host of selectedHosts) {
    if (host === "antigravity") {
      const profiles = directories(path.join(home, ".amux", "agy-accounts", "profiles"));
      const roots = [hosts.antigravity, ...profiles.map(p => path.join(p, "antigravity-cli"))];
      const seen = new Set();
      for (const root of roots) {
        if (!fs.existsSync(root)) continue;
        const resolved = fs.realpathSync(root);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        try { agyCatalog(root, workspace, add, missing); }
        catch { warnings.push("Cannot read an Antigravity index. Check permissions and Node.js SQLite support."); }
      }
      continue;
    }
    const codex = host === "codex";
    const roots = codex ? ["sessions", "archived_sessions"].map(d => path.join(hosts.codex, d))
      : directories(path.join(hosts[host], "projects"));
    for (const root of roots) {
      for (const file of logFiles(root, codex)) {
        if (file.endsWith(".zst") && !zlib.createZstdDecompress) {
          compressed++;
          continue;
        }
        try {
          const before = stamp(file);
          add(host, file, await metadata(host, file), before);
        } catch { unreadable++; }
      }
    }
    const titles = path.join(hosts.codex, "session_index.jsonl");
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
  if (compressed) warnings.push("Compressed logs skipped without Zstandard support: " + compressed + ". Use Node.js 24+.");
  if (unreadable) warnings.push("Unreadable local logs across all workspaces: " + unreadable);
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
