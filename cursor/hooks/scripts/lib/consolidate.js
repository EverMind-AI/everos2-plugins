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

function readRawStore(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (isPlainObject(parsed) && isPlainObject(parsed.connections)) {
      return { connections: { ...parsed.connections } };
    }
  } catch { /* missing or unreadable -> start fresh */ }
  return { connections: {} };
}

function writeRawStore(filePath, store) {
  const entries = Object.entries(store.connections)
    .filter(([, v]) => isPlainObject(v))
    .sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
    .slice(0, MAX_CONNECTIONS);
  const pruned = { connections: Object.fromEntries(entries) };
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
  if (!filePath || !key) return {};
  const store = readRawStore(filePath);
  return isPlainObject(store.connections[key]) ? { ...store.connections[key] } : {};
}

export function mutateConsolidationEntry(config, mutator, { lockTimeoutMs = STATE_LOCK_TIMEOUT_MS } = {}) {
  const filePath = consolidateStatePath(config);
  const key = connectionKey(config);
  if (!filePath || !key) return { ok: false, entry: {} };
  const release = acquireLock(filePath, lockTimeoutMs);
  if (!release) return { ok: false, entry: readConsolidationEntry(config) };
  try {
    const store = readRawStore(filePath);
    const cur = isPlainObject(store.connections[key]) ? { ...store.connections[key] } : {};
    const next = mutator(cur);
    if (next === null || next === undefined) return { ok: true, entry: cur };
    store.connections[key] = { ...next, updatedAt: Date.now() };
    writeRawStore(filePath, store);
    return { ok: true, entry: store.connections[key] };
  } catch {
    return { ok: false, entry: readConsolidationEntry(config) };
  } finally {
    release();
  }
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

async function reconcilePendingTask(client, config, entry, { now, signal, debug }) {
  if (!entry.pendingTaskId) return { inFlight: false, entry };
  try {
    const task = await client.getTask(entry.pendingTaskId, signal);
    const state = task?.state;
    if (state === "queued" || state === "running") {
      return { inFlight: true, entry };
    }
    if (state === "done") {
      const saved = mutateConsolidationEntry(config, (cur) => {
        if (cur.pendingTaskId !== entry.pendingTaskId) return null;
        const next = {
          ...cur,
          lastWatermarkId: maxId(cur.lastWatermarkId, cur.pendingWatermarkId),
          lastConsolidatedAt: cur.pendingSince ?? cur.lastConsolidatedAt,
        };
        delete next.pendingTaskId;
        delete next.pendingWatermarkId;
        delete next.pendingSince;
        delete next.pendingQueuedAt;
        delete next.lastFailedAt;
        return next;
      });
      return { inFlight: false, entry: saved.entry };
    }
    if (state === "dead") {
      const saved = mutateConsolidationEntry(config, (cur) => {
        if (cur.pendingTaskId !== entry.pendingTaskId) return null;
        const next = { ...cur, lastFailedAt: now };
        delete next.pendingTaskId;
        delete next.pendingWatermarkId;
        delete next.pendingSince;
        delete next.pendingQueuedAt;
        return next;
      });
      debug?.(`previous consolidation task ${entry.pendingTaskId} died; cooling down without advancing watermark`);
      return { inFlight: false, failed: true, entry: saved.entry };
    }
    return { inFlight: true, entry };
  } catch (err) {
    if (err?.status === 404) {
      const saved = mutateConsolidationEntry(config, (cur) => {
        if (cur.pendingTaskId !== entry.pendingTaskId) return null;
        const next = { ...cur };
        delete next.pendingTaskId;
        delete next.pendingWatermarkId;
        delete next.pendingSince;
        delete next.pendingQueuedAt;
        return next;
      });
      return { inFlight: false, entry: saved.entry };
    }
    debug?.(`GET /tasks/${entry.pendingTaskId} failed (deferring consolidation): ${err?.message ?? err}`);
    return { inFlight: true, entry };
  }
}

/**
 * Evaluate the plugin-side leaf consolidation trigger and call
 * `POST /memories/consolidate` when due.
 *
 * - `mode: "idle"` (SessionStart / long-running idle timer): records activity
 *   and ONLY queries the engine if strictly more than `consolidateIdleMs` (4h)
 *   elapsed since the previous recorded activity. Triggers on >= 30 (or >= 200)
 *   new daytime leaves.
 * - `mode: "capture"` (after a turn is written): records activity and queries
 *   the engine if idle (> 4h) OR if `consolidateCheckIntervalMs` elapsed since
 *   the last check. Triggers on >= 200 new daytime leaves, or >= 30 when idle.
 *
 * Always fail-open: network/timeout errors are logged via `debug` and never
 * disrupt the host hook.
 */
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

  let prevActivityAt = null;
  let snapshot = {};
  if (touchActivity) {
    const mutated = mutateConsolidationEntry(config, (cur) => {
      prevActivityAt = typeof cur.lastActivityAt === "number" ? cur.lastActivityAt : null;
      snapshot = { ...cur };
      return { ...cur, lastActivityAt: now };
    });
    if (!mutated.ok) {
      snapshot = readConsolidationEntry(config);
      prevActivityAt = typeof snapshot.lastActivityAt === "number" ? snapshot.lastActivityAt : null;
    }
  } else {
    snapshot = readConsolidationEntry(config);
    prevActivityAt = typeof snapshot.lastActivityAt === "number" ? snapshot.lastActivityAt : null;
  }

  const idleMs = prevActivityAt !== null ? now - prevActivityAt : 0;
  const idleDue = prevActivityAt !== null && idleMs > idleThresholdMs;
  const countCheckDue =
    typeof snapshot.lastCheckedAt !== "number" || now - snapshot.lastCheckedAt >= checkIntervalMs;

  if (mode === "idle" && !idleDue) {
    return { triggered: false, reason: "not_idle" };
  }
  if (mode === "capture" && !idleDue && !countCheckDue) {
    return { triggered: false, reason: "throttled" };
  }
  if (
    !snapshot.pendingTaskId &&
    typeof snapshot.lastFailedAt === "number" &&
    now - snapshot.lastFailedAt < CONSOLIDATE_FAIL_COOLDOWN_MS
  ) {
    return { triggered: false, reason: "cooldown" };
  }

  const sig = signal ?? deadline(CONSOLIDATE_TIMEOUT_MS);
  try {
    const reconciled = await reconcilePendingTask(client, config, snapshot, { now, signal: sig, debug });
    if (reconciled.inFlight) {
      mutateConsolidationEntry(config, (cur) => ({ ...cur, lastCheckedAt: now }));
      return { triggered: false, reason: "in_flight" };
    }
    if (reconciled.failed) {
      mutateConsolidationEntry(config, (cur) => ({ ...cur, lastCheckedAt: now }));
      return { triggered: false, reason: "previous_failed" };
    }
    const entry = reconciled.entry;

    let effectiveSubject = subjectId ?? config.subject ?? null;
    if (!effectiveSubject) {
      try {
        const me = await client.me(sig);
        effectiveSubject = me?.subject?.id ?? null;
      } catch (err) {
        debug?.(`consolidation GET /me failed: ${err?.message ?? err}`);
      }
    }

    const cap = Math.max(highCount, idleCount);
    const { count, maxLeafId, maxLeafMs } = await countNewLeaves(client, {
      subjectId: effectiveSubject,
      watermark: entry,
      cap,
      signal: sig,
    });

    let reason = null;
    if (count >= highCount) reason = "count";
    else if (idleDue && count >= idleCount) reason = "idle";

    if (!reason) {
      mutateConsolidationEntry(config, (cur) => ({ ...cur, lastCheckedAt: now }));
      return { triggered: false, reason: "below_threshold", count };
    }

    const body = entry.lastConsolidatedAt ? { since: entry.lastConsolidatedAt } : {};
    const res = await client.consolidate(body, sig);
    const taskIds = Array.isArray(res?.task_ids) ? res.task_ids : [];
    const nextSince = new Date((maxLeafMs ?? now) + 1).toISOString();

    mutateConsolidationEntry(config, (cur) => {
      if (taskIds.length > 0) {
        return {
          ...cur,
          pendingTaskId: taskIds[0],
          pendingWatermarkId: maxId(cur.lastWatermarkId, maxLeafId),
          pendingSince: nextSince,
          pendingQueuedAt: now,
          lastCheckedAt: now,
        };
      }
      const next = {
        ...cur,
        lastWatermarkId: maxId(cur.lastWatermarkId, maxLeafId),
        lastConsolidatedAt: nextSince,
        lastCheckedAt: now,
      };
      delete next.pendingTaskId;
      delete next.pendingWatermarkId;
      delete next.pendingSince;
      delete next.pendingQueuedAt;
      return next;
    });

    debug?.(`triggered consolidation (${reason}): ${count} new leaf memories -> tasks=${JSON.stringify(taskIds)}`);
    return { triggered: true, reason, count, taskIds };
  } catch (err) {
    debug?.(`consolidation check failed (ignored): ${err?.message ?? err}`);
    return { triggered: false, reason: "error", error: err?.message ?? String(err) };
  }
}

/**
 * For long-running in-process hosts (`opencode`, `pi`, `dsh`): arm a `.unref()`'d
 * timer to re-check after `consolidateIdleMs` of quiet time. Re-reads the shared
 * state file when it fires so activity in another host plugin resets the clock.
 */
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
      if (typeof cur.lastActivityAt === "number") {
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
