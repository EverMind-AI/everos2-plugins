/** Discover primary host sessions from their recorded workspace, never from chat text. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import zlib from "node:zlib";
import { workBuddyMetadata } from "../workbuddy/history.mjs";
import { discoverQwen, qwenMtime, qwenStamp } from "../qwenwork/history.mjs";
import { historyRoots } from "./locations.mjs";
import { historyReaderFor } from "../../../build/plugin-registry.mjs";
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

import { discoverDoubao, doubaoStamp, doubaoMtime } from "../doubaowork/history.mjs";

export { within };

export function printable(value) {
  return stripVTControlCharacters(String(value)).replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

const home = os.homedir();
export const hosts = historyRoots(home);

// Embedded callers and tests can supply another profile. Never inherit the
// launching process's archives when an isolated environment was requested.
export function sourcesFor(env) {
  const root = env.HOME || env.USERPROFILE;
  if (!root || !path.isAbsolute(root)) return {};
  const sources = historyRoots(root, env);
  return root === home && Object.keys(hosts).every(key => sources[key] === hosts[key]) ? hosts : sources;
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
      if (
        p.source?.subagent || p.source === "subagent" || p.thread_source === "subagent"
        || p.source?.internal || p.source === "internal"
        || p.source === "guardian_review" || p.source === "memory_consolidation"
        || p.thread_source === "guardian_review" || p.thread_source === "memory_consolidation"
      ) return null;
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

function agyCatalog(root, workspace, add, missing, recent, agentReview, locate) {
  const dbPath = path.join(root, "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return;
  const { DatabaseSync } = process.getBuiltinModule?.("node:sqlite") ?? {};
  if (!DatabaseSync) throw new Error("SQLite unavailable");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const snippet = !locate && agentReview && db.prepare("PRAGMA table_info(conversation_summaries)").all()
      .some(col => col.name === "preview") ? ", CASE WHEN length(preview) <= 512 THEN preview END AS snippet" : "";
    const query = db.prepare(
      "SELECT conversation_id, workspace_uris, last_modified_time" + (locate ? "" : ", title") + snippet + " FROM conversation_summaries " +
      "WHERE coalesce(parent_conversation_id, '') = ''",
    );
    for (const row of query.iterate()) {
      const id = row.conversation_id;
      if (!validPathId(id)) continue;
      let dirs;
      try {
        dirs = JSON.parse(row.workspace_uris).map(uri => fileURLToPath(uri));
      } catch { continue; }
      if (locate) { for (const dir of dirs) locate(id,dir,Date.parse(row.last_modified_time)); continue; }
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
    const reader = historyReaderFor(target.host);
    if (reader === "opencode") return opencodeStamp(target);
    if (reader === "doubaowork") return doubaoStamp(target);
    if (reader === "qwenwork") return qwenStamp(target);
    if (reader === "hermes") return hermesStamp(target);
    if (reader === "cursor") return cursorStamp(target);
    return stamp(target.file);
  }
  const file = target;
  const full = path.join(path.dirname(file), "transcript_full.jsonl");
  return fileStamp(file) + (path.basename(file) === "transcript.jsonl" ? "+" + fileStamp(full) : "");
}

/** Last modification timestamp (ms) scoped to the session itself, never sibling sessions in a shared DB. */
export function activityMtime(item) {
  const reader = historyReaderFor(item.host);
  if (reader === "opencode") return opencodeMtime(item);
  if (reader === "doubaowork") return doubaoMtime(item);
  if (reader === "qwenwork") return qwenMtime(item);
  if (reader === "hermes") return hermesMtime(item);
  if (reader === "cursor") return cursorMtime(item);
  return fs.statSync(item.file).mtimeMs;
}

function asArray(value) {
  return Array.isArray(value) ? value.filter(Boolean) : (value ? [value] : []);
}

export async function discover(workspace, selectedHosts, { recent = false, sourceRoots = hosts, agentReview = false, locationsSince, updatedSince, excludeSession } = {}) {
  // Directory discovery uses session headers, timestamps and host indexes.
  // No transcript snippets, titles or project files are returned at this stage.
  const locations = new Map();
  const locating = Number.isFinite(locationsSince);
  const multiple = Array.isArray(workspace) || workspace instanceof Set;
  const found = new Map();
  const ambiguous = new Set();
  const missing = new Set();
  const warnings = [];
  const counters = { unreadable: 0, compressed: 0 };

  function remember(host, file, meta, before) {
    const format = historyReaderFor(host);
    const idOk = format === "opencode" || format === "hermes" ? validDbId(meta?.id) : validPathId(meta?.id);
    if (!meta || !idOk || !within(workspace, meta.cwd)) return;
    const key = host + ":" + meta.id;
    const stat = fs.statSync(file);
    const size = Number.isFinite(meta.size) ? meta.size : stat.size;
    const mtimeMs = Number.isFinite(meta.mtime) ? meta.mtime : stat.mtimeMs;
    const snapshotStamp = before ?? stamp({ ...meta, host, file });
    const previous = found.get(key);
    if (multiple && previous && path.resolve(previous.cwd) !== path.resolve(meta.cwd)) {
      ambiguous.add(key);
      return;
    }
    const prevCompressed = previous && (previous.file.endsWith(".zst") || previous.file.endsWith(".zstd"));
    if (previous && (previous.mtime > mtimeMs || (previous.mtime === mtimeMs && !prevCompressed))) return;
    const activity = Date.parse(meta.time);
    found.set(key, {
      ...meta, host, file, key, stamp: snapshotStamp, size, mtime: mtimeMs,
      time: Number.isFinite(activity) ? activity : recent ? null : mtimeMs,
      ...(recent && !Number.isFinite(activity) ? { time_unknown: true } : {}),
    });
  }

  for (const owner of selectedHosts) {
    const host = historyReaderFor(owner);
    const ownRoot = sourceRoots[owner];
    const locate = locating ? (id,dir,time) => {
      if (excludeSession?.host===owner && excludeSession.id===id) return;
      if (!Number.isFinite(time) || typeof dir!=="string" || !path.isAbsolute(dir)) { counters.unreadable++; return; }
      if (time < locationsSince || time > Date.now() || dir===path.dirname(dir)) return;
      const keys = locations.get(dir) ?? new Set();
      keys.add(owner + ":" + id);
      locations.set(dir, keys);
    } : undefined;
    const useDefaults = owner === host && sourceRoots === hosts;
    const add = (_format, file, meta, before) => remember(owner, file, meta, before);
    if (host === "antigravity") {
      const profiles = useDefaults ? directories(path.join(home, ".amux", "agy-accounts", "profiles")) : [];
      const roots = [ownRoot,
        ...((recent || locating) && useDefaults ? [path.join(home, ".gemini", "antigravity")] : []),
        ...profiles.map(p => path.join(p, "antigravity-cli"))].flat().filter(Boolean);
      const seen = new Set();
      for (const root of roots) {
        if (!fs.existsSync(root)) continue;
        const resolved = fs.realpathSync(root);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        try { agyCatalog(root, workspace, add, missing, recent, agentReview, locate); }
        catch { warnings.push("Cannot read an Antigravity index. Check permissions and Node.js SQLite support."); }
      }
      continue;
    }
    if (host === "doubaowork") {
      for (const root of asArray(ownRoot)) discoverDoubao(root, workspace, add, warnings, locate);
      continue;
    }
    if (host === "qwenwork") {
      for (const root of asArray(ownRoot)) discoverQwen(root, workspace, add, warnings, counters, locate);
      continue;
    }
    if (host === "pi") {
      const roots = [
        ...asArray(ownRoot),
        ...(useDefaults && process.env.PI_CODING_AGENT_SESSION_DIR ? [process.env.PI_CODING_AGENT_SESSION_DIR] : []),
      ];
      if (roots.length) discoverPi(roots, workspace, add, counters, recent, locate);
      continue;
    }
    if (host === "opencode") {
      const roots = asArray(ownRoot);
      if (roots.length) discoverOpenCode(roots, workspace, add, warnings, recent, locate);
      continue;
    }
    if (host === "dsh") {
      const roots = asArray(ownRoot);
      if (roots.length) discoverDsh(roots, workspace, add, counters, recent, locate);
      continue;
    }
    if (host === "hermes") {
      const roots = asArray(ownRoot);
      if (roots.length) discoverHermes(roots, workspace, add, warnings, recent, locate);
      continue;
    }
    if (host === "cursor") {
      const roots = asArray(ownRoot);
      if (roots.length) discoverCursor(roots, workspace, add, warnings, counters, recent, locate);
      continue;
    }
    if (host !== "codex" && host !== "claude-code" && host !== "workbuddy") throw new Error("History import is unavailable for this assistant.");
    const codex = host === "codex";
    if (!ownRoot) continue;
    const roots = codex ? ["sessions", "archived_sessions"].map(d => path.join(ownRoot, d))
      : directories(path.join(ownRoot, "projects"));
    for (const root of roots) {
      for (const file of logFiles(root, codex)) {
        if (file.endsWith(".zst") && !zlib.createZstdDecompress) {
          counters.compressed++;
          continue;
        }
        try {
          const mtime = fs.statSync(file).mtimeMs;
          if ((locate && mtime < locationsSince) || (updatedSince !== undefined && mtime < updatedSince)) continue;
          if (locate || (multiple && host !== "workbuddy")) {
            const header = await metadata(host,file,false);
            if (locate) {
              if (validPathId(header?.id)) locate(header.id,header.cwd,mtime);
              continue;
            }
            if (!header || !within(workspace,header.cwd)) continue;
          }
          const before = stamp(file);
          const meta = host === "workbuddy"
            ? await workBuddyMetadata(file, workspace, rows(file))
            : await metadata(host, file, recent);
          add(host, file, meta, before);
        } catch { counters.unreadable++; }
      }
    }
    if (locate) continue;
    const titles = path.join(ownRoot ?? "", "session_index.jsonl");
    if (codex && fs.existsSync(titles)) {
      try {
        for await (const row of rows(titles)) {
          const item = found.get(owner + ":" + row.id);
          if (item) item.title = row.thread_name;
        }
      } catch { warnings.push("Some Codex titles are unavailable."); }
    }
  }
  for (const key of ambiguous) found.delete(key);
  if (ambiguous.size) warnings.push("Session IDs with conflicting working directories were skipped: " + ambiguous.size);
  for (const key of found.keys()) missing.delete(key);
  if (missing.size) warnings.push("Antigravity sessions in this workspace without a local transcript: " + missing.size);
  if (counters.compressed) warnings.push("Compressed logs skipped without Zstandard support: " + counters.compressed + ". Use Node.js 24+.");
  if (counters.unreadable) warnings.push("Unreadable local logs across all workspaces: " + counters.unreadable);
  if (locating) return { locations:[...locations].map(([directory,keys])=>({directory,keys:[...keys]})), warnings };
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
