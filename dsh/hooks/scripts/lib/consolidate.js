import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  AGENT_LEAF_TYPES,
  CONSOLIDATE_CHECK_INTERVAL_MS,
  CONSOLIDATE_FAIL_COOLDOWN_MS,
  CONSOLIDATE_IDLE_LEAF_COUNT,
  CONSOLIDATE_IDLE_MS,
  CONSOLIDATE_LEAF_COUNT,
  CONSOLIDATE_TIMEOUT_MS,
  STATE_LOCK_TIMEOUT_MS,
} from "./constants.js";
import { deadline } from "./everos.js";
import { connectionKey } from "./state.js";

/**
 * Plugin-side automatic consolidation trigger for AgentMemory (`POST /memories/consolidate`).
 *
 * Counts ONLY the caller's own newly extracted leaf memories
 * (`state`, `experience`, `constraint` — excluding container nodes `agent_node`
 * and `constraint_context`, teammates' memories, and consolidation's own outputs)
 * since the last completed consolidation watermark:
 *
 * 1. Immediate trigger: >= `consolidateCount` (default 200) new leaf memories.
 * 2. Idle trigger: >= `consolidateIdleCount` (default 30) new leaf memories AND
 *    strictly more than `consolidateIdleMs` (default 4 hours) since the last
 *    recorded activity across all EverOS host plugins on this machine.
 *
 * State is stored alongside `plugin.json` (`consolidate-state.json`), keyed by
 * `connectionKey(config)` so every host plugin shares one cross-host activity
 * clock and watermark per engine/account while test sandboxes stay isolated.
 */

const LEAF_TYPE_SET = new Set(AGENT_LEAF_TYPES);
const LIST_PAGE_LIMIT = 200;
const MAX_PAGES_PER_TYPE = 3;
const MAX_CONNECTIONS = 16;
const CORRUPT_LOCK_REAP_MS = 60_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const UUIDV7_HEX = /^[0-9a-f]{32}$/i;

/** Active `.unref()`'d idle timers for long-running in-process hosts (opencode, pi, dsh). */
const idleTimers = new Map();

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
const CHECK_LEASE_MS = 45_000;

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

function retryDelay(failures) {
  return Math.floor(Math.min(900_000, 30_000 * 2 ** Math.min(5, failures - 1)) * (0.75 + Math.random() * 0.5));
}

/** Extract UTC epoch ms from a 32-hex EverOS UUIDv7 id, or null for non-UUIDv7 ids. */
export function uuidv7TimestampMs(id) {
  if (typeof id !== "string" || !UUIDV7_HEX.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 12), 16);
  return Number.isFinite(ms) && ms >= 1e12 ? ms : null;
}

function maxId(a, b) {
  if (!a) return b || undefined;
  if (!b) return a;
  return b > a ? b : a;
}

/** Whether `engineStatus` (if known) explicitly rules out `agent_memory.consolidate`. */
export function isConsolidationSupported(engineStatus) {
  if (!engineStatus || !engineStatus.ok) return true;
  if (Array.isArray(engineStatus.strategies)) {
    return engineStatus.strategies.includes("agent_memory.consolidate");
  }
  return true;
}

/**
 * Whether `item` counts as one of the caller's newly extracted daytime leaf
 * memories (`state`, `experience`, `constraint`), excluding container nodes,
 * teammates' shared memories, and `agent_memory.consolidate`'s own outputs
 * (person-scoped consolidation writes `source.session = null`).
 */
export function isOwnDaytimeLeaf(item, subjectId) {
  if (!item || typeof item.id !== "string" || !item.id) return false;
  if (!LEAF_TYPE_SET.has(item.type)) return false;
  if (item.status !== undefined && item.status !== "valid") return false;
  if (subjectId && item.source?.subject && item.source.subject !== subjectId) return false;
  if (typeof item.source?.session !== "string" || !item.source.session.trim()) return false;
  return true;
}

/**
 * Whether `item` was written strictly after the last completed consolidation
 * watermark (`lastWatermarkId` preferred; falls back to `lastConsolidatedAt`).
 */
export function isNewerThanWatermark(item, watermark) {
  if (!watermark) return true;
  if (typeof watermark.lastWatermarkId === "string" && watermark.lastWatermarkId) {
    return item.id > watermark.lastWatermarkId;
  }
  if (typeof watermark.lastConsolidatedAt === "string" && watermark.lastConsolidatedAt) {
    const sinceMs = Date.parse(watermark.lastConsolidatedAt);
    if (!Number.isFinite(sinceMs)) return true;
    const itemMs = uuidv7TimestampMs(item.id) ?? (item.source?.at ? Date.parse(item.source.at) : NaN);
    if (Number.isFinite(itemMs)) return itemMs > sinceMs;
  }
  return true;
}

async function countTypeLeaves(client, type, { subjectId, watermark, cap, signal }) {
  let count = 0;
  let maxLeafId = null;
  let maxLeafMs = null;
  let cursor = undefined;

  for (let page = 0; page < MAX_PAGES_PER_TYPE; page += 1) {
    const params = { type, limit: LIST_PAGE_LIMIT };
    if (cursor) params.cursor = cursor;
    const res = await client.listMemories(params, signal);
    const items = Array.isArray(res?.items) ? res.items : [];
    if (items.length === 0) break;

    let hitWatermark = false;
    for (const item of items) {
      if (!isNewerThanWatermark(item, watermark)) {
        // `GET /memories` is strictly newest-first (`order=("-id",)`), so once
        // we reach the watermark every remaining item is older.
        hitWatermark = true;
        break;
      }
      if (!isOwnDaytimeLeaf(item, subjectId)) continue;
      count += 1;
      if (!maxLeafId || item.id > maxLeafId) maxLeafId = item.id;
      const ms = uuidv7TimestampMs(item.id);
      if (ms !== null && (maxLeafMs === null || ms > maxLeafMs)) maxLeafMs = ms;
      if (count >= cap) return { count, maxLeafId, maxLeafMs };
    }
    if (hitWatermark || !res?.next_cursor || items.length < LIST_PAGE_LIMIT) break;
    cursor = res.next_cursor;
  }
  return { count, maxLeafId, maxLeafMs };
}

/**
 * Count the caller's newly extracted daytime leaf memories across
 * `state`, `experience`, and `constraint`, capped at `cap`.
 */
export async function countNewLeaves(client, { subjectId, watermark, cap, signal }) {
  const perType = await Promise.all(
    AGENT_LEAF_TYPES.map((type) => countTypeLeaves(client, type, { subjectId, watermark, cap, signal })),
  );
  let count = 0;
  let maxLeafId = null;
  let maxLeafMs = null;
  for (const part of perType) {
    count += part.count;
    if (part.maxLeafId && (!maxLeafId || part.maxLeafId > maxLeafId)) maxLeafId = part.maxLeafId;
    if (part.maxLeafMs !== null && (maxLeafMs === null || part.maxLeafMs > maxLeafMs)) maxLeafMs = part.maxLeafMs;
  }
  return { count, maxLeafId, maxLeafMs };
}

async function reconcilePendingTask(client, entry, now, signal) {
  if (!entry.pendingTaskId) return null;
  let task;
  try {
    task = await client.getTask(entry.pendingTaskId, signal);
  } catch (err) {
    if (err?.status !== 404) throw err;
    task = { state: "missing" };
  }
  if (["queued", "running"].includes(task?.state)) return "in_flight";
  if (task?.state === "done") {
    if (task.next_task != null) {
      if (typeof task.next_task !== "string" || !task.next_task.trim()) throw new Error("invalid continuation");
      entry.pendingTaskId = task.next_task;
      return "in_flight";
    }
    entry.lastWatermarkId = maxId(entry.lastWatermarkId, entry.pendingWatermarkId);
    entry.lastConsolidatedAt = entry.pendingSince ?? entry.lastConsolidatedAt;
    delete entry.lastFailedAt;
  } else if (task?.state === "dead") {
    entry.lastFailedAt = now;
  } else if (task?.state !== "missing") {
    throw new Error("invalid task state");
  }
  delete entry.pendingTaskId;
  delete entry.pendingWatermarkId;
  delete entry.pendingSince;
  delete entry.pendingQueuedAt;
  return task.state === "dead" ? "previous_failed" : null;
}

export async function maybeConsolidate(
  client,
  config,
  {
    mode = "capture",
    subjectId = null,
    engineStatus = null,
    now = Date.now(),
    signal = null,
    debug = null,
    touchActivity = true,
  } = {},
) {
  if (!config?.url || !config?.key) return { triggered: false, reason: "disconnected" };
  const enabled = config.consolidateAuto ?? true;
  if (!enabled) return { triggered: false, reason: "disabled" };
  if (!isConsolidationSupported(engineStatus)) {
    return { triggered: false, reason: "strategy_unavailable" };
  }

  const highCount = config.consolidateCount ?? CONSOLIDATE_LEAF_COUNT;
  const idleCount = config.consolidateIdleCount ?? CONSOLIDATE_IDLE_LEAF_COUNT;
  const idleThresholdMs = config.consolidateIdleMs ?? CONSOLIDATE_IDLE_MS;
  const checkIntervalMs = config.consolidateCheckIntervalMs ?? CONSOLIDATE_CHECK_INTERVAL_MS;

  if (Date.now() < (storageRetry.get(consolidateStatePath(config)) ?? 0)) {
    return { triggered: false, reason: "storage_backoff" };
  }
  // Reserve before counting. Hold only the file mutation lock, never across
  // network I/O. A crashed host relinquishes the reservation on expiry.
  const token = randomBytes(16).toString("hex");
  let idleDue, skip;
  const claimed = mutateConsolidationEntry(config, (cur) => {
    idleDue = typeof cur.lastActivityAt === "number" && now - cur.lastActivityAt > idleThresholdMs;
    if (touchActivity) cur.lastActivityAt = now;
    if (cur.checkUntil > now) skip = "in_flight";
    else if (cur.retryAt > now) skip = "backoff";
    else if (mode === "idle" && !idleDue) skip = "not_idle";
    else if (!idleDue && now - cur.lastCheckedAt < checkIntervalMs) skip = "throttled";
    else if (!cur.pendingTaskId && now - cur.lastFailedAt < CONSOLIDATE_FAIL_COOLDOWN_MS) skip = "cooldown";
    if (!skip) {
      cur.checkToken = token;
      cur.checkUntil = now + CHECK_LEASE_MS;
    }
    return cur;
  }, { debug, stage: "claim" });
  if (!claimed.ok || skip) return { triggered: false, reason: skip ?? "storage_unavailable" };

  const entry = claimed.entry;
  const originalTask = entry.pendingTaskId;
  const owns = (cur) => cur?.checkToken === token && cur.pendingTaskId === originalTask;
  const budget = () => {
    const timeout = deadline(CONSOLIDATE_TIMEOUT_MS);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };
  const finish = (result) => {
    const saved = mutateConsolidationEntry(config, (cur) => {
      if (!owns(cur)) return null;
      delete entry.checkToken;
      delete entry.checkUntil;
      entry.lastActivityAt = cur.lastActivityAt;
      entry.lastCheckedAt = now;
      if (result.reason === "error") {
        entry.failures = Math.min(6, (entry.failures ?? 0) + 1);
        entry.retryAt = now + retryDelay(entry.failures);
      } else {
        delete entry.failures;
        delete entry.retryAt;
      }
      return entry;
    }, { debug, stage: "finish" });
    return saved.ok ? result : { triggered: false, reason: "lost_reservation" };
  };
  try {
    const wait = await reconcilePendingTask(client, entry, now, budget());
    if (wait) return finish({ triggered: false, reason: wait });
    const effectiveSubject = subjectId ?? config.subject ?? (await client.me(budget()))?.subject?.id;
    if (!effectiveSubject) throw new Error("missing subject");
    const { count, maxLeafId, maxLeafMs } = await countNewLeaves(client, {
      subjectId: effectiveSubject, watermark: entry, cap: Math.max(highCount, idleCount), signal: budget(),
    });
    const reason = count >= highCount ? "count" : idleDue && count >= idleCount ? "idle" : null;
    if (!reason) return finish({ triggered: false, reason: "below_threshold", count });
    if (!owns(readConsolidationEntry(config))) return { triggered: false, reason: "lost_reservation" };
    const body = entry.lastConsolidatedAt ? { since: entry.lastConsolidatedAt } : {};
    const { task_ids: taskIds } = await client.consolidate(body, budget());
    if (!Array.isArray(taskIds) || !taskIds.length || !taskIds.every(id => typeof id === "string" && id.trim())) {
      throw new Error("missing task receipt");
    }
    entry.pendingTaskId = taskIds[0];
    entry.pendingWatermarkId = maxId(entry.lastWatermarkId, maxLeafId);
    entry.pendingSince = new Date((maxLeafMs ?? now) + 1).toISOString();
    entry.pendingQueuedAt = now;
    return finish({ triggered: true, reason, count, taskIds });
  } catch {
    debug?.("consolidation check failed, deferring retry");
    return finish({ triggered: false, reason: "error" });
  }
}

/** Recheck the shared activity clock after this host has gone quiet. */
export function scheduleIdleConsolidation(client, config, { subjectId = null, engineStatus = null, debug = null } = {}) {
  const key = connectionKey(config);
  if (!key || !(config?.consolidateAuto ?? true) || !isConsolidationSupported(engineStatus)) return;
  const prev = idleTimers.get(key);
  if (prev) clearTimeout(prev);
  const idleMs = config.consolidateIdleMs ?? CONSOLIDATE_IDLE_MS;
  const arm = (delayMs) => {
    const timer = setTimeout(() => {
      idleTimers.delete(key);
      const now = Date.now();
      const cur = readConsolidationEntry(config);
      if (typeof cur?.lastActivityAt === "number") {
        const remaining = idleMs - (now - cur.lastActivityAt);
        if (remaining > 0) {
          arm(Math.max(1000, remaining + 1000));
          return;
        }
      }
      void maybeConsolidate(client, config, {
        mode: "idle",
        subjectId,
        engineStatus,
        now,
        debug,
        touchActivity: false,
      });
    }, Math.max(1000, delayMs));
    timer.unref?.();
    idleTimers.set(key, timer);
  };
  arm(idleMs + 1000);
}

export function clearIdleConsolidationTimers() {
  for (const timer of idleTimers.values()) clearTimeout(timer);
  idleTimers.clear();
}
