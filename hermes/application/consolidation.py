"""Reconcile pending tasks and schedule consolidation for this identity."""

from __future__ import annotations

import logging
import secrets
import time
from typing import Any

from ..core.memory.consolidation import (
    AGENT_LEAF_TYPES,
    CONSOLIDATE_FAIL_COOLDOWN_MS,
    CONSOLIDATE_TIMEOUT_S,
    _iso_from_ms,
    _max_id,
    is_consolidation_supported,
    is_newer_than_watermark,
    is_own_daytime_leaf,
    uuidv7_timestamp_ms,
)
from ..ports.client import ClientConfig
from ..ports.memory import ConsolidationClient, ConsolidationStore, ResourceMissingError

logger = logging.getLogger(__name__)

_LIST_PAGE_LIMIT = 200

_CHECK_LEASE_MS = 45_000


def count_new_leaves(
    client: ConsolidationClient,
    *,
    subject_id: str | None,
    watermark: dict[str, Any],
    cap: int,
    timeout: float = CONSOLIDATE_TIMEOUT_S,
) -> tuple[int, str | None, int | None]:
    total = 0
    max_leaf_id: str | None = None
    max_leaf_ms: int | None = None

    deadline = time.monotonic() + timeout
    for mem_type in AGENT_LEAF_TYPES:
        cursor: str | None = None
        seen: set[str] = set()
        # A short or filtered page can still have a continuation.
        while True:
            params: dict[str, Any] = {"type": mem_type, "limit": _LIST_PAGE_LIMIT}
            if cursor:
                params["cursor"] = cursor
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            res = client.list_memories(params, timeout=remaining)
            items = (
                res.get("items")
                if isinstance(res, dict) and isinstance(res.get("items"), list)
                else []
            )
            next_cursor = res.get("next_cursor") if isinstance(res, dict) else None
            if next_cursor and (not isinstance(next_cursor, str) or next_cursor in seen):
                raise ValueError("invalid memory list continuation")
            hit_watermark = False
            for item in items:
                if not is_newer_than_watermark(item, watermark):
                    hit_watermark = True
                    break
                if not is_own_daytime_leaf(item, subject_id):
                    continue
                total += 1
                item_id = str(item["id"])
                if not max_leaf_id or item_id > max_leaf_id:
                    max_leaf_id = item_id
                ms = uuidv7_timestamp_ms(item_id)
                if ms is not None and (max_leaf_ms is None or ms > max_leaf_ms):
                    max_leaf_ms = ms
                if total >= cap:
                    return total, max_leaf_id, max_leaf_ms
            if hit_watermark or not next_cursor:
                break
            seen.add(next_cursor)
            cursor = next_cursor

    return total, max_leaf_id, max_leaf_ms


def _reconcile_pending_task(
    client: ConsolidationClient, entry: dict[str, Any], now_ms: int, timeout: float
) -> str | None:
    if not entry.get("pendingTaskId"):
        return None
    try:
        task = client.get_task(entry["pendingTaskId"], timeout=timeout)
    except ResourceMissingError:
        task = {"state": "missing"}
    state = task.get("state")
    if state in ("queued", "running"):
        return "in_flight"
    if state == "done":
        follow = task.get("next_task")
        if follow is not None:
            if not isinstance(follow, str) or not follow.strip():
                raise ValueError("invalid continuation")
            entry["pendingTaskId"] = follow
            return "in_flight"
        result = task.get("result")
        through = result.get("consolidated_through") if isinstance(result, dict) else None
        if through is not None:
            ms = uuidv7_timestamp_ms(through)
            if ms is None:
                raise ValueError("invalid consolidation boundary")
            entry["lastWatermarkId"] = _max_id(entry.get("lastWatermarkId"), through)
            # Include the boundary millisecond. The engine compares full IDs.
            if entry["lastWatermarkId"] == through:
                entry["lastConsolidatedAt"] = _iso_from_ms(ms)
        else:
            if wm := _max_id(entry.get("lastWatermarkId"), entry.get("pendingWatermarkId")):
                entry["lastWatermarkId"] = wm
            if entry.get("pendingSince"):
                entry["lastConsolidatedAt"] = entry["pendingSince"]
        entry.pop("lastFailedAt", None)
    elif state == "dead":
        entry["lastFailedAt"] = now_ms
    elif state != "missing":
        raise ValueError("invalid task state")
    for k in ("pendingTaskId", "pendingWatermarkId", "pendingSince", "pendingQueuedAt"):
        entry.pop(k, None)
    return "previous_failed" if state == "dead" else None


def maybe_consolidate(
    client: ConsolidationClient,
    cfg: ClientConfig,
    *,
    store: ConsolidationStore,
    mode: str = "capture",
    subject_id: str | None = None,
    engine_status: dict[str, Any] | None = None,
    now_ms: int | None = None,
    timeout: float = CONSOLIDATE_TIMEOUT_S,
) -> dict[str, Any]:
    """Schedule only when a reserved check reaches the configured threshold."""
    if not cfg.connected:
        return {"triggered": False, "reason": "disconnected"}
    if not cfg.consolidate_auto:
        return {"triggered": False, "reason": "disabled"}
    if not is_consolidation_supported(engine_status):
        return {"triggered": False, "reason": "strategy_unavailable"}

    at_ms = int(time.time() * 1000) if now_ms is None else now_ms
    if store.backoff():
        return {"triggered": False, "reason": "storage_backoff"}
    token = secrets.token_hex(16)
    skip = None
    idle_due = False

    def claim(cur: dict[str, Any]) -> dict[str, Any]:
        nonlocal skip, idle_due
        prev = cur.get("lastActivityAt")
        idle_due = prev is not None and at_ms - prev > cfg.consolidate_idle_ms
        cur["lastActivityAt"] = at_ms
        if cur.get("checkUntil", 0) > at_ms:
            skip = "in_flight"
        elif cur.get("retryAt", 0) > at_ms:
            skip = "backoff"
        elif mode == "idle" and not idle_due:
            skip = "not_idle"
        elif (
            not idle_due
            and "lastCheckedAt" in cur
            and at_ms - cur["lastCheckedAt"] < cfg.consolidate_check_interval_ms
        ):
            skip = "throttled"
        elif (
            not cur.get("pendingTaskId")
            and "lastFailedAt" in cur
            and at_ms - cur["lastFailedAt"] < CONSOLIDATE_FAIL_COOLDOWN_MS
        ):
            skip = "cooldown"
        else:
            cur.update(checkToken=token, checkUntil=at_ms + _CHECK_LEASE_MS)
        return cur

    ok, entry = store.mutate(claim, stage="claim")
    if not ok or skip:
        return {"triggered": False, "reason": skip or "storage_unavailable"}
    original = entry.get("pendingTaskId")

    def owns(cur: dict[str, Any]) -> bool:
        return cur.get("checkToken") == token and cur.get("pendingTaskId") == original

    def finish(reason: str, **fields: Any) -> dict[str, Any]:
        def save(cur: dict[str, Any]) -> dict[str, Any] | None:
            if not owns(cur):
                return None
            entry.pop("checkToken")
            entry.pop("checkUntil")
            entry.update(lastActivityAt=cur.get("lastActivityAt"), lastCheckedAt=at_ms)
            if reason == "error":
                entry["failures"] = min(6, entry.get("failures", 0) + 1)
                entry["retryAt"] = at_ms + store.retry_delay(entry["failures"])
            else:
                entry.pop("failures", None)
                entry.pop("retryAt", None)
            return entry

        saved, _ = store.mutate(save, stage="finish")
        if not saved:
            return {"triggered": False, "reason": "lost_reservation"}
        return {"triggered": "task_ids" in fields, "reason": reason, **fields}

    try:
        wait = _reconcile_pending_task(client, entry, at_ms, timeout)
        if wait:
            return finish(wait)
        status = engine_status or {}
        flags = status.get("raw") or status
        if status.get("ok") and flags.get("consolidation_trigger") is True:
            idle = idle_due and cfg.consolidate_idle_count < cfg.consolidate_count
            minimum = cfg.consolidate_idle_count if idle else cfg.consolidate_count
            if not owns(store.read()):
                return {"triggered": False, "reason": "lost_reservation"}
            response = client.consolidate(
                auto_trigger={"reason": "idle" if idle else "count", "min_count": minimum},
                timeout=timeout,
            )
            count = response.get("pending_leaf_count")
            if type(count) is not int or count < 0:
                raise ValueError("missing pending count")
            if count < minimum and response.get("task_ids") == []:
                return finish("below_threshold", count=count)
            reason = "count" if count >= cfg.consolidate_count else "idle"
            leaf = ms = None
        else:
            subject = (
                subject_id or cfg.subject or client.me(timeout=timeout)["subject"]["id"]
            )
            if not subject:
                raise ValueError("missing subject")
            count, leaf, ms = count_new_leaves(
                client,
                subject_id=subject,
                watermark=entry,
                cap=max(cfg.consolidate_count, cfg.consolidate_idle_count),
                timeout=timeout,
            )
            if count >= cfg.consolidate_count:
                reason = "count"
            elif idle_due and count >= cfg.consolidate_idle_count:
                reason = "idle"
            else:
                return finish("below_threshold", count=count)
            if not owns(store.read()):
                return {"triggered": False, "reason": "lost_reservation"}
            response = client.consolidate(
                since=entry.get("lastConsolidatedAt"), timeout=timeout
            )
        task_ids = response.get("task_ids")
        if (
            not isinstance(task_ids, list)
            or not task_ids
            or not all(isinstance(t, str) and t.strip() for t in task_ids)
        ):
            raise ValueError("missing task receipt")
        entry.update(
            pendingTaskId=task_ids[0],
            pendingQueuedAt=at_ms,
        )
        if leaf:
            entry["pendingSince"] = _iso_from_ms((ms if ms is not None else at_ms) + 1)
        if wm := _max_id(entry.get("lastWatermarkId"), leaf):
            entry["pendingWatermarkId"] = wm
        return finish(reason, count=count, task_ids=task_ids)
    except Exception:
        logger.debug("consolidation check failed, deferring retry")
        return finish("error")
