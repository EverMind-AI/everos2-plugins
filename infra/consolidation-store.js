// Shared cross-host storage. All network work happens outside this lock.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { STATE_LOCK_TIMEOUT_MS } from "../ports/constants.js";
import { connectionKey } from "./state.js";

const MAX_CONNECTIONS = 16;
const CORRUPT_LOCK_REAP_MS = 60_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function consolidateStatePath(config) {
  const dir = config?.pluginConfig ? path.dirname(config.pluginConfig) : config?.dataDir;
  if (!dir) return null;
  return path.join(dir, "consolidate-state.json");
}

function readLockInfo(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) return parsed;
  } catch { /* ignore */ }
  return null;
}

function acquireLock(filePath, timeoutMs = STATE_LOCK_TIMEOUT_MS) {
  const lockPath = `${filePath}.lock`;
  const start = Date.now();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify({ pid: process.pid, at: start });

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try { fs.writeFileSync(fd, payload); } finally { fs.closeSync(fd); }
      return () => { try { fs.unlinkSync(lockPath); } catch { /* ignore */ } };
    } catch (err) {
      if (err?.code !== "EEXIST") return null;
      const info = readLockInfo(lockPath);
      if (info && Number.isInteger(info.pid) && !isProcessAlive(info.pid)) {
        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
        continue;
      }
      if (!info) {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > CORRUPT_LOCK_REAP_MS) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch { continue; }
      }
      if (Date.now() - start >= timeoutMs) return null;
      sleepSync(Math.min(10, Math.max(1, timeoutMs - (Date.now() - start))));
    }
  }
}

// A failed read must never become an empty write. This backoff is process-local
// because a broken store cannot safely record its own retry deadline.
const storageRetry = new Map();

function validEntry(entry) {
  return isPlainObject(entry)
    && ["lastWatermarkId", "pendingWatermarkId", "pendingTaskId", "checkToken"]
      .every(k => !(k in entry) || (typeof entry[k] === "string" && entry[k].trim()))
    && ["pendingSince", "lastConsolidatedAt"]
      .every(k => !(k in entry) || (typeof entry[k] === "string" && Number.isFinite(Date.parse(entry[k]))))
    && ["lastActivityAt", "lastCheckedAt", "lastFailedAt", "updatedAt", "checkUntil", "retryAt", "failures"]
      .every(k => !(k in entry) || (Number.isSafeInteger(entry[k]) && entry[k] >= 0));
}

function readRawStore(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { connections: {} };
    throw err;
  }
  const store = JSON.parse(raw);
  if (!isPlainObject(store) || !isPlainObject(store.connections)
      || !Object.values(store.connections).every(validEntry)) {
    throw new Error("invalid store");
  }
  return store;
}

function writeRawStore(filePath, store) {
  const entries = Object.entries(store.connections)
    .filter(([, v]) => isPlainObject(v))
    .sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
    .slice(0, MAX_CONNECTIONS);
  const pruned = { ...store, connections: Object.fromEntries(entries) };
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.consolidate.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(pruned), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function readConsolidationEntry(config) {
  const filePath = consolidateStatePath(config);
  const key = connectionKey(config);
  if (!filePath || !key) return null;
  try {
    const store = readRawStore(filePath);
    return { ...store.connections[key] };
  } catch {
    return null;
  }
}

export function mutateConsolidationEntry(config, mutator, { lockTimeoutMs = STATE_LOCK_TIMEOUT_MS, debug, stage = "update" } = {}) {
  const filePath = consolidateStatePath(config);
  const key = connectionKey(config);
  if (!filePath || !key) return { ok: false };
  let release;
  try {
    release = acquireLock(filePath, lockTimeoutMs);
    if (!release) {
      debug?.(`consolidation stage=${stage} ok=false code=locked`);
      return { ok: false };
    }
    const store = readRawStore(filePath);
    const cur = store.connections[key] ?? {};
    const next = mutator({ ...cur });
    if (!next) return { ok: false };
    // A local random label is sufficient for correlating diagnostics. Never
    // emit connection keys, task ids, credential hashes or filesystem paths.
    const instance = /^[a-f0-9]{16}$/.test(store.instance) ? store.instance : randomBytes(8).toString("hex");
    const hit = Object.hasOwn(store.connections, key);
    store.instance = instance;
    store.connections[key] = { ...next, updatedAt: Date.now() };
    writeRawStore(filePath, store);
    storageRetry.delete(filePath);
    debug?.(`consolidation stage=${stage} instance=${instance} hit=${hit} ok=true`);
    return { ok: true, entry: store.connections[key] };
  } catch (err) {
    storageRetry.set(filePath, Date.now() + retryDelay(1));
    debug?.(`consolidation stage=${stage} ok=false code=${err?.code ?? "invalid_store"}`);
    return { ok: false };
  } finally {
    release?.();
  }
}

export function retryDelay(failures) {
  return Math.floor(Math.min(900_000, 30_000 * 2 ** Math.min(5, failures - 1)) * (0.75 + Math.random() * 0.5));
}

export function storageBackoff(config) {
  return Date.now() < (storageRetry.get(consolidateStatePath(config)) ?? 0);
}
