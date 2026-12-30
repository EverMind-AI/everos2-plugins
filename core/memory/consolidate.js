import { serviceFailure } from "#everos/errors";
import { mutateConsolidationEntry, readConsolidationEntry, retryDelay, storageBackoff } from "#everos/consolidation-store";
export { consolidateStatePath, mutateConsolidationEntry, readConsolidationEntry } from "#everos/consolidation-store";
import { randomBytes } from "node:crypto";
import {
  AGENT_LEAF_TYPES,
  CONSOLIDATE_CHECK_INTERVAL_MS,
  CONSOLIDATE_FAIL_COOLDOWN_MS,
  CONSOLIDATE_IDLE_LEAF_COUNT,
  CONSOLIDATE_IDLE_MS,
  CONSOLIDATE_LEAF_COUNT,
  CONSOLIDATE_TIMEOUT_MS,
} from "../../ports/constants.js";
import { deadline } from "#everos/memory-client";
import { connectionKey } from "#everos/session-store";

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
const CHECK_LEASE_MS = 45_000;
const UUIDV7_HEX = /^[0-9a-f]{32}$/i;

/** Active `.unref()`'d idle timers for long-running in-process hosts (opencode, pi, dsh). */
const idleTimers = new Map();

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
  let cursor;
  const seen = new Set();

  // The server can filter rows after pagination. Only its cursor tells us
  // whether there is another page, even when the visible page is empty.
  while (true) {
    signal?.throwIfAborted();
    const params = { type, limit: LIST_PAGE_LIMIT };
    if (cursor) params.cursor = cursor;
    const res = await client.listMemories(params, signal);
    const items = Array.isArray(res?.items) ? res.items : [];
    signal?.throwIfAborted();
    const next = res?.next_cursor;
    if (next && (typeof next !== "string" || seen.has(next))) {
      throw new Error("invalid memory list cursor");
    }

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
    if (hitWatermark || !next) break;
    seen.add(next);
    cursor = next;
  }
  return { count, maxLeafId, maxLeafMs };
}

/**
 * Count the caller's newly extracted daytime leaf memories across
 * `state`, `experience`, and `constraint`, capped at `cap`.
 */
export async function countNewLeaves(client, { subjectId, watermark, cap, signal = deadline(CONSOLIDATE_TIMEOUT_MS) }) {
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
    if (serviceFailure(err) !== "missing") throw err;
    task = { state: "missing" };
  }
  if (["queued", "running"].includes(task?.state)) return "in_flight";
  if (task?.state === "done") {
    if (task.next_task != null) {
      if (typeof task.next_task !== "string" || !task.next_task.trim()) throw new Error("invalid continuation");
      entry.pendingTaskId = task.next_task;
      return "in_flight";
    }
    // Work that finishes while the job waits can be covered by the same run.
    // Only the final receipt knows the boundary. Older engines omit it.
    const through = task.result?.consolidated_through;
    if (through != null) {
      const ms = uuidv7TimestampMs(through);
      if (ms === null) throw new Error("invalid consolidation boundary");
      entry.lastWatermarkId = maxId(entry.lastWatermarkId, through);
      // The server applies the exact ID. Keep its millisecond inclusive so
      // a later ID from that same millisecond remains eligible.
      if (entry.lastWatermarkId === through) entry.lastConsolidatedAt = new Date(ms).toISOString();
    } else {
      entry.lastWatermarkId = maxId(entry.lastWatermarkId, entry.pendingWatermarkId);
      entry.lastConsolidatedAt = entry.pendingSince ?? entry.lastConsolidatedAt;
    }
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

  if (storageBackoff(config)) {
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
    let count, reason, taskIds, maxLeafId, maxLeafMs;
    if (engineStatus?.ok && engineStatus.consolidationTrigger === true) {
      // Only the engine can read the completed cursor and count in the same
      // transaction. The client owns activity timing and user preferences.
      const idle = idleDue && idleCount < highCount;
      const minCount = idle ? idleCount : highCount;
      if (!owns(readConsolidationEntry(config))) return { triggered: false, reason: "lost_reservation" };
      const check = await client.consolidate({
        auto_trigger: { reason: idle ? "idle" : "count", min_count: minCount },
      }, budget());
      ({ task_ids: taskIds, pending_leaf_count: count } = check);
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("missing pending count");
      if (count < minCount && Array.isArray(taskIds) && !taskIds.length) {
        return finish({ triggered: false, reason: "below_threshold", count });
      }
      reason = count >= highCount ? "count" : "idle";
    } else {
      const effectiveSubject = subjectId ?? config.subject ?? (await client.me(budget()))?.subject?.id;
      if (!effectiveSubject) throw new Error("missing subject");
      ({ count, maxLeafId, maxLeafMs } = await countNewLeaves(client, {
        subjectId: effectiveSubject, watermark: entry, cap: Math.max(highCount, idleCount), signal: budget(),
      }));
      reason = count >= highCount ? "count" : idleDue && count >= idleCount ? "idle" : null;
      if (!reason) return finish({ triggered: false, reason: "below_threshold", count });
      if (!owns(readConsolidationEntry(config))) return { triggered: false, reason: "lost_reservation" };
      const body = entry.lastConsolidatedAt ? { since: entry.lastConsolidatedAt } : {};
      ({ task_ids: taskIds } = await client.consolidate(body, budget()));
    }
    if (!Array.isArray(taskIds) || !taskIds.length || !taskIds.every(id => typeof id === "string" && id.trim())) {
      throw new Error("missing task receipt");
    }
    entry.pendingTaskId = taskIds[0];
    if (maxLeafId) {
      entry.pendingWatermarkId = maxId(entry.lastWatermarkId, maxLeafId);
      entry.pendingSince = new Date((maxLeafMs ?? now) + 1).toISOString();
    }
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
