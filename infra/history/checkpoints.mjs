// Checkpoint files keep the existing paths, modes and atomic rename protocol.
import fs, { statSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export { statSync };
export const consumePreview = file => fs.unlinkSync(file);
export const hasCheckpoint = file => fs.existsSync(file);
export function directoryForImport(workspacePath) {
  const workspace = fs.realpathSync(workspacePath);
  if (!fs.statSync(workspace).isDirectory()) throw new Error("Workspace must be a directory.");
  return workspace;
}

export function importDeviceId(context) {
  const deviceFile = path.join(context.dir, "device.json");
  if (!fs.existsSync(deviceFile)) atomicJson(deviceFile, { id: randomUUID() });
  return readJson(deviceFile).id;
}

export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + randomUUID() + ".tmp";
  let fd;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
    // Persist the rename as well as the file contents before any HTTP write.
    // Windows does not expose a directory descriptor through Node's fs API.
    if (process.platform !== "win32") {
      const parent = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
export function manifestPath(context, kind, id) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error("Invalid local task identity.");
  return path.join(context.dir, kind, id + ".json");
}

export function localTasks(context) {
  const dir = path.join(context.dir, "tasks");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith(".json"))
    .map(name => ({ file: path.join(dir, name), task: readJson(path.join(dir, name)) })) : [];
}

export function previousCheckpoint(context, remote, matches) {
  // Look up only the server-confirmed request. Never import a directory,
  // reauthorize a preview or automatically claim an old worker's queue.
  const root = path.dirname(context.dir);
  if (!fs.existsSync(root)) return null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name) || entry.name === context.fingerprint) continue;
    const dir = path.join(root, entry.name);
    const file = manifestPath({ dir }, "tasks", remote.request_id);
    if (!fs.existsSync(file) || fs.existsSync(path.join(dir, "worker.lock")) ||
        !fs.lstatSync(path.dirname(file)).isDirectory() || !fs.lstatSync(file).isFile()) continue;
    const task = readJson(file);
    if (!matches(task, entry.name)) continue;
    const target = manifestPath(context, "tasks", remote.request_id);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (fs.existsSync(target)) throw new Error("Another worker already restored this checkpoint.");
    fs.renameSync(file, target);
    return { file: target, task };
  }
  return null;
}

export function importLocation(dataDir, fingerprint, env, defaults) {
  const dir = path.join(dataDir, "history-imports", fingerprint);
  const sourceRoots = env.EVEROS_HISTORY_SOURCES ? readJson(env.EVEROS_HISTORY_SOURCES) : defaults;
  return { dir, sourceRoots };
}
