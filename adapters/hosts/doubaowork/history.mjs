// Doubao's session folder contains no workspace. Only accept a local path
// recorded by the desktop for the exact conversation, never a chat mention.
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve as absolutePath } from "node:path";
import { traceDirectory, traceHash, sessionFolder, mainFolder, sessionFiles, parseTrace } from "./trajectory.mjs";
import { buildScanFromRaw, fileIdentity } from "../generic/generic-transcript.js";
import { parseHistoryCommand, setupRequest } from "../../../core/tools/command-input.js";
import { includesCredential } from "#everos/credentials";
import { within, fileStamp } from "../history/sources.mjs";

const indexes = new Map();
const logMarker = '[logifier-report]: ';
const logSuffix = '", source:  (0)';

function recordWorkspace(line, index) {
  const offset = line.indexOf(logMarker);
  if (!line.includes("[office-api-logger]") || offset < 0 || !line.includes("agent_task_param") || !line.endsWith(logSuffix)) return;
  try {
    const event = JSON.parse(line.slice(offset + logMarker.length, -logSuffix.length));
    if (!["Cmd: ConversationAdd", "Cmd: ConversationUpdate"].includes(event.message)) return;
    const info = JSON.parse(event.meta.conversation_info);
    const id = info.conversation_id;
    if (typeof id !== "string" || !/^\d{1,48}$/.test(id) || id !== event.meta.conversation_id) return;
    const task = JSON.parse(JSON.parse(info.extra).agent_task_param);
    const cwd = task.workspace;
    if (![2, "2"].includes(task.runtime_type) || typeof cwd !== "string" || !isAbsolute(cwd) ||
        cwd.includes("\0") || cwd.length > 4096 || absolutePath(cwd) === "/") {
      index.set(id, null);
      return;
    }
    if (!index.has(id)) index.set(id, absolutePath(cwd));
    else if (index.get(id) !== absolutePath(cwd)) index.set(id, null);
  } catch { /* Unrelated or truncated log records prove no workspace. */ }
}

// Cache only IDs and paths. Read the log in bounded chunks and never expose
// diagnostic lines, account data or logs as transcript content.
function workspaceIndex(root) {
  const dir = traceDirectory(root, "sdk_storage/log");
  const files = readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && /^saman_frontend_\d{4}\.\d{4}\.\d+\.log$/.test(f.name))
    .map(f => join(dir, f.name)).sort();
  const version = files.map(file => file + ":" + fileStamp(file)).join("|");
  const previous = indexes.get(root);
  if (previous?.version === version) return previous.index;
  const index = new Map();
  for (const file of files) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(256 * 1024);
    let rest = "", skip = false;
    try {
      const size = fstatSync(fd).size;
      for (let pos = 0; pos < size;) {
        const n = readSync(fd, buffer, 0, Math.min(size - pos, buffer.length), pos);
        if (!n) throw new Error("Doubao Work log changed.");
        pos += n;
        const rows = (rest + buffer.toString("latin1", 0, n)).split("\n");
        rest = rows.pop();
        for (const line of rows) {
          if (!skip && line.includes("agent_task_param")) recordWorkspace(Buffer.from(line, "latin1").toString("utf8"), index);
          skip = false;
        }
        if (rest.length > 1024 * 1024) { rest = ""; skip = true; }
      }
    } finally { closeSync(fd); }
  }
  indexes.set(root, { version, index });
  return index;
}

function readAssignment(root, nativeId, cwd) {
  const source = sessionFiles(root, nativeId);
  const { file, prompts, data, stat, traceStat } = source;
  // Trajectory rows have no turn ID or timestamp. Never guess which user
  // request a reply belongs to when multiple assignments share a file.
  if (prompts.length !== 1) throw new Error("Ambiguous Doubao Work turn boundaries.");
  const [{ content, ts }] = prompts;
  const cmd = parseHistoryCommand(content);
  if (cmd || setupRequest(content, true) || includesCredential(content)) throw new Error("Private or control turn.");
  const id = "dbw-" + nativeId;
  const key = "dbwh-" + traceHash(id + ":" + ts);
  const { tools, answer } = parseTrace(data, key, ts);
  if (!tools) throw new Error("Restricted Doubao Work turn.");
  const raw = [{ role: "user", id: key + "-u", content, ts }, ...tools];
  if (answer) raw.push({ role: "assistant", id: key + "-a", content: answer, ts: ts + raw.length });
  if (raw.length === 1) throw new Error("No reply or completed tool call.");
  const meta = { root, nativeId, file, cwd, id, time: new Date(ts).toISOString(),
    size: stat.size + traceStat.size, mtime: Math.max(stat.mtimeMs, traceStat.mtimeMs),
    ...(answer ? {} : { partial: "Final reply missing from local history" }) };
  return { meta, raw, source };
}

function verify(item) {
  if (!/^\d{1,48}$/.test(item.nativeId) || item.id !== "dbw-" + item.nativeId ||
      workspaceIndex(item.root).get(item.nativeId) !== item.cwd) throw new Error("Doubao Work workspace changed.");
  const { folder } = mainFolder(item.root, item.nativeId);
  if (join(folder, "assignment.md") !== item.file) throw new Error("Doubao Work main agent changed.");
  const stat = lstatSync(item.file);
  const traceStat = lstatSync(join(folder, "trajectory.jsonl"));
  if (![stat, traceStat].every(s => s.isFile() && s.nlink === 1)) throw new Error("Invalid Doubao Work files.");
  return { stat, traceStat };
}

export function doubaoStamp(item) {
  const { stat, traceStat } = verify(item);
  return [stat, traceStat].map(s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":")).join("|");
}

export function doubaoMtime(item) {
  const { stat, traceStat } = verify(item);
  return Math.max(stat.mtimeMs, traceStat.mtimeMs);
}

export function discoverDoubao(root, workspace, add, warnings, locate) {
  if (!existsSync(join(root, sessionFolder))) return;
  let skipped = 0;
  try {
    const index = workspaceIndex(root);
    for (const entry of readdirSync(traceDirectory(root, sessionFolder), { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d{1,48}$/.test(entry.name)) continue;
      const cwd = index.get(entry.name);
      if (!cwd) { skipped++; continue; }
      try {
        if (locate) {
          const {folder} = mainFolder(root,entry.name);
          locate("dbw-"+entry.name,cwd,lstatSync(join(folder,"trajectory.jsonl")).mtimeMs);
          continue;
        }
        if (!within(workspace, cwd)) continue;
        const { meta } = readAssignment(root, entry.name, cwd);
        add("doubaowork", meta.file, meta, doubaoStamp(meta));
      } catch { skipped++; }
    }
  } catch { warnings.push("Doubao Work session or workspace metadata unavailable."); }
  if (skipped) {
    warnings.push("Skipped " + skipped + " Doubao Work sessions with missing, restricted or ambiguous local data.");
  }
}

export function readDoubaoSnapshot(item, workspace) {
  if (!within(workspace, item.cwd)) throw new Error("Doubao Work session outside this workspace.");
  verify(item);
  const { raw, source } = readAssignment(item.root, item.nativeId, item.cwd);
  const scan = buildScanFromRaw(raw, { agentId: "doubaowork", turnKey: item.id,
    ino: source.stat.ino, fileId: fileIdentity(source.stat.ino, JSON.stringify(raw)), baseTs: raw[0].ts });
  return { ...scan, verifyFirstId: true };
}
