/** Flash Desktop uses a session database. Hook logs supply the public IDs
 * that were used for live capture, never the workspace or message body. */
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join as logPath } from "node:path";
import { flashFile, normalizeFlash, openFlash, promptText } from "./flash.mjs";
import { scanTranscript } from "../hooks/prompt-transcript.js";
import { parseHistoryCommand } from "../../../core/tools/command-input.js";
import { fileStamp, opencodeMtime, opencodeStamp, validPathId, within } from "../history/sources.mjs";

// Flash can mirror individual tool events in addition to the step-finish
// records. They have no native message key and are already read from part.
function isToolMirror(row) {
  const blocks = row.message?.content;
  if (row.message?.role !== row.type || !Array.isArray(blocks) || !blocks.length) return false;
  return blocks.every(block => row.type === "assistant"
    ? block?.type === "tool_use" && typeof block.id === "string" && block.id.length > 0
    : block?.type === "tool_result" && typeof block.tool_use_id === "string" && block.tool_use_id.length > 0);
}

function hookIndex(root) {
  const dir = logPath(root, "logs/hooks");
  const byPrompt = new Map();
  if (!existsSync(dir)) return byPrompt;
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid QwenWork hook directory.");
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
    const log = logPath(dir, file.name);
    const alias = { log, records: new Map() };
    for (const line of readFileSync(log, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (!["user", "assistant"].includes(row.type)) continue;
      if (row.isSidechain === true) continue;
      if (!validPathId(row.sessionId) || (alias.id && row.sessionId !== alias.id) ||
          !validPathId(row.uuid)) throw new Error("Invalid QwenWork hook identity.");
      alias.id = row.sessionId;
      const key = row.type === "user" ? row.promptId : row.message?.id;
      if (!Number.isFinite(Date.parse(row.timestamp))) throw new Error("Invalid QwenWork hook timestamp.");
      if (key == null && isToolMirror(row)) continue;
      if (!validPathId(key) || alias.records.has(key)) throw new Error("Ambiguous QwenWork hook message.");
      alias.records.set(key, { uuid: row.uuid, timestamp: row.timestamp });
      if (row.type === "user") {
        if (byPrompt.has(key)) throw new Error("Ambiguous QwenWork prompt.");
        byPrompt.set(key, alias);
      }
    }
  }
  return byPrompt;
}

function qwenSession(db, nativeId, workspace, index, snapshot) {
  const info = db.prepare("SELECT directory, parent_id, revert FROM session WHERE id=?").get(nativeId);
  if (!info || info.parent_id || info.revert || !within(workspace, info.directory) || info.directory === "/") {
    throw new Error("QwenWork session is outside this workspace or no longer eligible.");
  }
  const messages = db.prepare(
    "SELECT id,time_created,data FROM message WHERE session_id=? ORDER BY time_created,id",
  ).all(nativeId);
  const readParts = db.prepare(
    "SELECT id,time_created,data FROM part WHERE session_id=? AND message_id=? AND json_extract(data,'$.type') IN ('text','step-finish') ORDER BY time_created,id",
  );
  const entries = [];
  const workspaces = new Set([info.directory]);
  let alias, last = 0, off = false, personal = false, prompt;
  for (const row of messages) {
    const hook = index.get(row.id);
    if (hook && alias && hook !== alias) throw new Error("Mixed QwenWork hook identities.");
    alias ??= hook;
  }
  for (const m of messages) {
    const data = JSON.parse(m.data);
    if (data.role !== "user" && data.role !== "assistant") throw new Error("Unknown QwenWork role.");
    if (data.path?.cwd) workspaces.add(data.path.cwd);
    if (data.path?.cwd && !within(workspace, data.path.cwd)) throw new Error("Mixed QwenWork workspaces.");
    if (!validPathId(m.id)) throw new Error("Invalid QwenWork message ID.");
    const user = data.role === "user";
    if (user) {
      prompt = m.id;
    } else if (!prompt || data.parentID !== prompt) {
      throw new Error("Unexpected QwenWork message parent.");
    }
    const parts = readParts.all(nativeId, m.id).map(p => ({ id: p.id, data: JSON.parse(p.data) }));
    const end = parts.find(p => p.data.type === "step-finish");
    const text = parts.map(p => p.data).filter(p => p.type === "text" && !p.synthetic && !p.ignored)
      .map(p => p.text).join("\n");
    if (user) {
      if (!text) throw new Error("Missing QwenWork prompt.");
      const command = parseHistoryCommand(promptText(text));
      if (command?.name === "off" || command?.name === "pause") off = true;
      if (command?.name === "personal" || command?.personal) personal = true;
    }
    const at = data.time?.completed ?? data.time?.created ?? m.time_created;
    if (!Number.isFinite(at)) throw new Error("Missing QwenWork activity time.");
    last = Math.max(last, at);
    if (!snapshot || (!user && data.summary === true)) continue;
    const live = alias?.records.get(user ? m.id : end?.id);
    if (alias && !live) throw new Error("Incomplete QwenWork hook mapping. Preview again after the conversation ends.");
    const tools = !user && data.finish === "tool-calls";
    if (tools && !end) throw new Error("Incomplete QwenWork tool step.");
    entries.push({
      type: data.role, uuid: live?.uuid ?? m.id, timestamp: live?.timestamp ?? new Date(at).toISOString(),
      sessionId: nativeId, ...(user ? { promptId: m.id } : {}),
      message: { role: data.role, id: end?.id, content: tools ? [] : text, stop_reason: tools ? "tool_use" : "end_turn" },
    });
  }
  if (!prompt) throw new Error("Empty QwenWork session.");
  return {
    id: alias?.id ?? nativeId, nativeId, cwd: info.directory, workspaces: [...workspaces], time: new Date(last).toISOString(),
    hookFile: alias?.log, off, personal, entries,
  };
}

export function qwenStamp(item) {
  const version = opencodeStamp({ file: item.file, id: item.nativeId });
  return item.hookFile ? version + ":" + fileStamp(item.hookFile) : version;
}

export function qwenMtime(item) {
  return Math.max(opencodeMtime({ file: item.file, id: item.nativeId }),
    item.hookFile ? lstatSync(item.hookFile).mtimeMs : 0);
}

export function discoverQwen(root, workspace, add, warnings, counters, locate) {
  const file = flashFile(root);
  if (!existsSync(file)) return;
  let db;
  try {
    db = openFlash(file);
    if (locate) {
      for (const row of db.prepare(
        "SELECT s.id, s.directory, MAX(m.time_created) AS time_updated FROM session s JOIN message m ON m.session_id=s.id " +
        "WHERE coalesce(s.parent_id,'')='' AND s.revert IS NULL GROUP BY s.id, s.directory",
      ).iterate()) {
        if (validPathId(row.id)) locate(row.id,row.directory,Number(row.time_updated));
      }
      return;
    }
    const index = hookIndex(root);
    for (const row of db.prepare("SELECT id,directory FROM session WHERE coalesce(parent_id,'')='' AND revert IS NULL").all()) {
      if (!validPathId(row.id) || !within(workspace, row.directory)) continue;
      try {
        const { entries, ...meta } = qwenSession(db, row.id, workspace, index, false);
        const item = { ...meta, file };
        add("qwenwork", file, { ...meta, root, mtime: qwenMtime(item) }, qwenStamp(item));
      } catch { counters.unreadable++; }
    }
  } catch {
    warnings.push("Cannot read QwenWork Flash Desktop history. Check the local logs and Node.js SQLite support.");
  } finally { db?.close(); }
}

export function readQwenSnapshot(item, workspace, { filterSetup = true } = {}) {
  if (flashFile(item.root) !== item.file) throw new Error("QwenWork profile changed.");
  const db = openFlash(item.file);
  if (!db) throw new Error("QwenWork database unavailable.");
  try {
    const current = qwenSession(db, item.nativeId, workspace, hookIndex(item.root), true);
    if (current.off) return null;
    if (current.id !== item.id || current.cwd !== item.cwd || current.personal !== item.personal ||
        current.hookFile !== item.hookFile) throw new Error("QwenWork session changed. Preview again.");
    return normalizeFlash(scanTranscript(current.entries), db, filterSetup);
  } finally { db.close(); }
}
