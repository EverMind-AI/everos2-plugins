"""Plugin-side automatic leaf consolidation trigger for Hermes Agent.

Mirrors the Node adapters' `consolidate.js` and
shares the same `~/.config/everos2/consolidate-state.json` file and connection
key format so all 8 EverOS host plugins coordinate one cross-host activity clock
and consolidation watermark per engine/account:

- Immediate trigger: >= 200 newly extracted daytime leaf memories
  (`state`, `experience`, `constraint`; excludes container nodes, teammates'
  memories, and `agent_memory.consolidate`'s own outputs).
- Idle trigger: >= 30 newly extracted daytime leaf memories AND > 4 hours since
  the last recorded activity.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import re
import secrets
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .client import ClientConfig, Everos2Client, EverosError

logger = logging.getLogger(__name__)

AGENT_LEAF_TYPES = ("state", "experience", "constraint")
_LEAF_TYPE_SET = frozenset(AGENT_LEAF_TYPES)
CONSOLIDATE_LEAF_COUNT = 200
CONSOLIDATE_IDLE_LEAF_COUNT = 30
CONSOLIDATE_IDLE_MS = 4 * 60 * 60 * 1000
CONSOLIDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000
CONSOLIDATE_TIMEOUT_S = 3.0
CONSOLIDATE_FAIL_COOLDOWN_MS = 15 * 60 * 1000
_LIST_PAGE_LIMIT = 200
_MAX_PAGES_PER_TYPE = 3
_MAX_CONNECTIONS = 16
_LOCK_TIMEOUT_S = 0.15
_CORRUPT_LOCK_REAP_S = 60.0
_UUIDV7_HEX_RE = re.compile(r"^[0-9a-f]{32}$", re.I)


def connection_key(cfg: ClientConfig) -> str | None:
    """Stable connection key matching JS `state.js:connectionKey`."""
    if not cfg.url and not cfg.key:
        return None
    key_tag = hashlib.sha256(cfg.key.encode()).hexdigest()[:12] if cfg.key else None
    return json.dumps(
        [cfg.url or None, cfg.profile or "default", cfg.subject or None, key_tag],
        separators=(",", ":"),
    )


def consolidate_state_path(cfg: ClientConfig) -> Path | None:
    if cfg.plugin_config is not None:
        return cfg.plugin_config.parent / "consolidate-state.json"
    return cfg.client_config.parent / "consolidate-state.json"


def _is_process_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _read_lock_info(lock_path: Path) -> dict[str, Any] | None:
    try:
        parsed = json.loads(lock_path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def _acquire_lock(file_path: Path, timeout_s: float = _LOCK_TIMEOUT_S) -> Path | None:
    lock_path = Path(f"{file_path}.lock")
    file_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    deadline = time.monotonic() + timeout_s
    payload = json.dumps({"pid": os.getpid(), "at": int(time.time() * 1000)}).encode()

    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            try:
                os.write(fd, payload)
            finally:
                os.close(fd)
            return lock_path
        except FileExistsError:
            info = _read_lock_info(lock_path)
            if (
                info
                and isinstance(info.get("pid"), int)
                and not _is_process_alive(info["pid"])
            ):
                with contextlib.suppress(OSError):
                    lock_path.unlink()
                continue
            if info is None:
                try:
                    age = time.time() - lock_path.stat().st_mtime
                    if age > _CORRUPT_LOCK_REAP_S:
                        lock_path.unlink()
                        continue
                except OSError:
                    continue
            if time.monotonic() >= deadline:
                return None
            time.sleep(min(0.01, max(0.001, deadline - time.monotonic())))
        except OSError:
            return None


def _read_raw_store(file_path: Path) -> dict[str, dict[str, Any]]:
    try:
        parsed = json.loads(file_path.read_text(encoding="utf-8"))
        if isinstance(parsed, dict) and isinstance(parsed.get("connections"), dict):
            return {
                k: dict(v)
                for k, v in parsed["connections"].items()
                if isinstance(k, str) and isinstance(v, dict)
            }
    except Exception:
        pass
    return {}


def _write_raw_store(file_path: Path, connections: dict[str, dict[str, Any]]) -> None:
    ordered = sorted(
        ((k, v) for k, v in connections.items() if isinstance(v, dict)),
        key=lambda kv: kv[1].get("updatedAt") or 0,
        reverse=True,
    )[:_MAX_CONNECTIONS]
    payload = json.dumps({"connections": dict(ordered)}, separators=(",", ":"))
    file_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = file_path.parent / f".consolidate.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    try:
        tmp.write_text(payload, encoding="utf-8")
        with contextlib.suppress(OSError):
            os.chmod(tmp, 0o600)
        os.replace(tmp, file_path)
    except Exception:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
        raise


def read_consolidation_entry(cfg: ClientConfig) -> dict[str, Any]:
    file_path = consolidate_state_path(cfg)
    key = connection_key(cfg)
    if file_path is None or key is None:
        return {}
    return dict(_read_raw_store(file_path).get(key) or {})


def mutate_consolidation_entry(
    cfg: ClientConfig, mutator: Any
) -> tuple[bool, dict[str, Any]]:
    file_path = consolidate_state_path(cfg)
    key = connection_key(cfg)
    if file_path is None or key is None:
        return False, {}
    lock_path = _acquire_lock(file_path)
    if lock_path is None:
        return False, read_consolidation_entry(cfg)
    try:
        conns = _read_raw_store(file_path)
        cur = dict(conns.get(key) or {})
        nxt = mutator(cur)
        if nxt is None:
            return True, cur
        nxt_copy = dict(nxt)
        nxt_copy["updatedAt"] = int(time.time() * 1000)
        conns[key] = nxt_copy
        _write_raw_store(file_path, conns)
        return True, nxt_copy
    except Exception:
        return False, read_consolidation_entry(cfg)
    finally:
        with contextlib.suppress(OSError):
            lock_path.unlink()


def uuidv7_timestamp_ms(item_id: str) -> int | None:
    if not isinstance(item_id, str) or not _UUIDV7_HEX_RE.fullmatch(item_id):
        return None
    ms = int(item_id[:12], 16)
    return ms if ms >= 1_000_000_000_000 else None


def _max_id(a: str | None, b: str | None) -> str | None:
    if not a:
        return b or None
    if not b:
        return a
    return b if b > a else a


def _parse_iso_ms(raw: str | None) -> int | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def _iso_from_ms(ms: int) -> str:
    return (
        datetime.fromtimestamp(ms / 1000.0, tz=UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def is_consolidation_supported(engine_status: dict[str, Any] | None) -> bool:
    if not isinstance(engine_status, dict) or not engine_status.get("ok"):
        return True
    raw = (
        engine_status.get("raw")
        if isinstance(engine_status.get("raw"), dict)
        else engine_status
    )
    strategies = raw.get("strategies")
    if isinstance(strategies, list):
        return "agent_memory.consolidate" in strategies
    return True


def is_own_daytime_leaf(item: dict[str, Any], subject_id: str | None) -> bool:
    if not isinstance(item, dict):
        return False
    item_id = item.get("id")
    if not isinstance(item_id, str) or not item_id:
        return False
    if item.get("type") not in _LEAF_TYPE_SET:
        return False
    status = item.get("status")
    if status is not None and status != "valid":
        return False
    source = item.get("source") if isinstance(item.get("source"), dict) else {}
    src_subject = source.get("subject")
    if subject_id and src_subject and src_subject != subject_id:
        return False
    src_session = source.get("session")
    return isinstance(src_session, str) and bool(src_session.strip())


def is_newer_than_watermark(
    item: dict[str, Any], watermark: dict[str, Any] | None
) -> bool:
    if not watermark:
        return True
    wm_id = watermark.get("lastWatermarkId")
    if isinstance(wm_id, str) and wm_id:
        return str(item.get("id") or "") > wm_id
    wm_since = watermark.get("lastConsolidatedAt")
    since_ms = _parse_iso_ms(wm_since) if isinstance(wm_since, str) else None
    if since_ms is not None:
        item_ms = uuidv7_timestamp_ms(str(item.get("id") or ""))
        if item_ms is None:
            source = item.get("source") if isinstance(item.get("source"), dict) else {}
            item_ms = _parse_iso_ms(source.get("at"))
        if item_ms is not None:
            return item_ms > since_ms
    return True


def count_new_leaves(
    client: Everos2Client,
    *,
    subject_id: str | None,
    watermark: dict[str, Any],
    cap: int,
    timeout: float = CONSOLIDATE_TIMEOUT_S,
) -> tuple[int, str | None, int | None]:
    total = 0
    max_leaf_id: str | None = None
    max_leaf_ms: int | None = None

    for mem_type in AGENT_LEAF_TYPES:
        cursor: str | None = None
        for _page in range(_MAX_PAGES_PER_TYPE):
            params: dict[str, Any] = {"type": mem_type, "limit": _LIST_PAGE_LIMIT}
            if cursor:
                params["cursor"] = cursor
            res = client.list_memories(params, timeout=timeout)
            items = (
                res.get("items")
                if isinstance(res, dict) and isinstance(res.get("items"), list)
                else []
            )
            if not items:
                break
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
            next_cursor = res.get("next_cursor") if isinstance(res, dict) else None
            if hit_watermark or not next_cursor or len(items) < _LIST_PAGE_LIMIT:
                break
            cursor = str(next_cursor)

    return total, max_leaf_id, max_leaf_ms


def _reconcile_pending_task(
    client: Everos2Client,
    cfg: ClientConfig,
    entry: dict[str, Any],
    *,
    now_ms: int,
    timeout: float,
) -> tuple[bool, bool, dict[str, Any]]:
    pending_id = entry.get("pendingTaskId")
    if not isinstance(pending_id, str) or not pending_id:
        return False, False, entry
    try:
        task = client.get_task(pending_id, timeout=timeout)
        state = task.get("state") if isinstance(task, dict) else None
        if state in ("queued", "running"):
            return True, False, entry
        if state == "done":

            def _promote(cur: dict[str, Any]) -> dict[str, Any] | None:
                if cur.get("pendingTaskId") != pending_id:
                    return None
                nxt = dict(cur)
                wm = _max_id(cur.get("lastWatermarkId"), cur.get("pendingWatermarkId"))
                if wm:
                    nxt["lastWatermarkId"] = wm
                if cur.get("pendingSince"):
                    nxt["lastConsolidatedAt"] = cur["pendingSince"]
                for k in (
                    "pendingTaskId",
                    "pendingWatermarkId",
                    "pendingSince",
                    "pendingQueuedAt",
                    "lastFailedAt",
                ):
                    nxt.pop(k, None)
                return nxt

            _, updated = mutate_consolidation_entry(cfg, _promote)
            return False, False, updated
        if state == "dead":

            def _mark_failed(cur: dict[str, Any]) -> dict[str, Any] | None:
                if cur.get("pendingTaskId") != pending_id:
                    return None
                nxt = dict(cur)
                nxt["lastFailedAt"] = now_ms
                for k in (
                    "pendingTaskId",
                    "pendingWatermarkId",
                    "pendingSince",
                    "pendingQueuedAt",
                ):
                    nxt.pop(k, None)
                return nxt

            _, updated = mutate_consolidation_entry(cfg, _mark_failed)
            return False, True, updated
        return True, False, entry
    except EverosError as err:
        if err.status == 404:

            def _clear(cur: dict[str, Any]) -> dict[str, Any] | None:
                if cur.get("pendingTaskId") != pending_id:
                    return None
                nxt = dict(cur)
                for k in (
                    "pendingTaskId",
                    "pendingWatermarkId",
                    "pendingSince",
                    "pendingQueuedAt",
                ):
                    nxt.pop(k, None)
                return nxt

            _, updated = mutate_consolidation_entry(cfg, _clear)
            return False, False, updated
        logger.debug(
            "[everos] GET /tasks/%s failed (deferring consolidation): %s",
            pending_id,
            err,
        )
        return True, False, entry
    except Exception as err:
        logger.debug(
            "[everos] GET /tasks/%s failed (deferring consolidation): %s",
            pending_id,
            err,
        )
        return True, False, entry


def maybe_consolidate(
    client: Everos2Client,
    cfg: ClientConfig,
    *,
    mode: str = "capture",
    subject_id: str | None = None,
    engine_status: dict[str, Any] | None = None,
    now_ms: int | None = None,
    timeout: float = CONSOLIDATE_TIMEOUT_S,
) -> dict[str, Any]:
    """Evaluate leaf-only consolidation thresholds and call `POST /memories/consolidate`."""
    if not cfg.connected:
        return {"triggered": False, "reason": "disconnected"}
    if not cfg.consolidate_auto:
        return {"triggered": False, "reason": "disabled"}
    if not is_consolidation_supported(engine_status):
        return {"triggered": False, "reason": "strategy_unavailable"}

    at_ms = int(time.time() * 1000) if now_ms is None else now_ms
    prev_activity: int | None = None
    snapshot: dict[str, Any] = {}

    def _touch(cur: dict[str, Any]) -> dict[str, Any]:
        nonlocal prev_activity, snapshot
        raw_prev = cur.get("lastActivityAt")
        prev_activity = int(raw_prev) if isinstance(raw_prev, (int, float)) else None
        snapshot = dict(cur)
        nxt = dict(cur)
        nxt["lastActivityAt"] = at_ms
        return nxt

    ok, _ = mutate_consolidation_entry(cfg, _touch)
    if not ok:
        snapshot = read_consolidation_entry(cfg)
        raw_prev = snapshot.get("lastActivityAt")
        prev_activity = int(raw_prev) if isinstance(raw_prev, (int, float)) else None

    idle_ms = (at_ms - prev_activity) if prev_activity is not None else 0
    idle_due = prev_activity is not None and idle_ms > cfg.consolidate_idle_ms
    last_checked = snapshot.get("lastCheckedAt")
    count_check_due = (
        not isinstance(last_checked, (int, float))
        or (at_ms - int(last_checked)) >= cfg.consolidate_check_interval_ms
    )

    if mode == "idle" and not idle_due:
        return {"triggered": False, "reason": "not_idle"}
    if mode == "capture" and not idle_due and not count_check_due:
        return {"triggered": False, "reason": "throttled"}

    last_failed = snapshot.get("lastFailedAt")
    if (
        not snapshot.get("pendingTaskId")
        and isinstance(last_failed, (int, float))
        and (at_ms - int(last_failed)) < CONSOLIDATE_FAIL_COOLDOWN_MS
    ):
        return {"triggered": False, "reason": "cooldown"}

    try:
        in_flight, failed, entry = _reconcile_pending_task(
            client, cfg, snapshot, now_ms=at_ms, timeout=timeout
        )
        if in_flight:
            mutate_consolidation_entry(cfg, lambda cur: {**cur, "lastCheckedAt": at_ms})
            return {"triggered": False, "reason": "in_flight"}
        if failed:
            mutate_consolidation_entry(cfg, lambda cur: {**cur, "lastCheckedAt": at_ms})
            return {"triggered": False, "reason": "previous_failed"}

        eff_subject = subject_id or cfg.subject
        if not eff_subject:
            with contextlib.suppress(Exception):
                me = client.me(timeout=timeout)
                sub = me.get("subject") if isinstance(me, dict) else None
                if isinstance(sub, dict) and sub.get("id"):
                    eff_subject = str(sub["id"])

        cap = max(cfg.consolidate_count, cfg.consolidate_idle_count)
        leaf_count, max_leaf_id, max_leaf_ms = count_new_leaves(
            client,
            subject_id=eff_subject,
            watermark=entry,
            cap=cap,
            timeout=timeout,
        )

        reason: str | None = None
        if leaf_count >= cfg.consolidate_count:
            reason = "count"
        elif idle_due and leaf_count >= cfg.consolidate_idle_count:
            reason = "idle"

        if reason is None:
            mutate_consolidation_entry(cfg, lambda cur: {**cur, "lastCheckedAt": at_ms})
            return {
                "triggered": False,
                "reason": "below_threshold",
                "count": leaf_count,
            }

        since = (
            entry.get("lastConsolidatedAt")
            if isinstance(entry.get("lastConsolidatedAt"), str)
            else None
        )
        res = client.consolidate(since=since, timeout=timeout)
        task_ids = (
            res.get("task_ids")
            if isinstance(res, dict) and isinstance(res.get("task_ids"), list)
            else []
        )
        next_since = _iso_from_ms(
            (max_leaf_ms if max_leaf_ms is not None else at_ms) + 1
        )

        def _record(cur: dict[str, Any]) -> dict[str, Any]:
            nxt = dict(cur)
            nxt["lastCheckedAt"] = at_ms
            if task_ids:
                nxt["pendingTaskId"] = str(task_ids[0])
                wm = _max_id(cur.get("lastWatermarkId"), max_leaf_id)
                if wm:
                    nxt["pendingWatermarkId"] = wm
                nxt["pendingSince"] = next_since
                nxt["pendingQueuedAt"] = at_ms
            else:
                wm = _max_id(cur.get("lastWatermarkId"), max_leaf_id)
                if wm:
                    nxt["lastWatermarkId"] = wm
                nxt["lastConsolidatedAt"] = next_since
                for k in (
                    "pendingTaskId",
                    "pendingWatermarkId",
                    "pendingSince",
                    "pendingQueuedAt",
                ):
                    nxt.pop(k, None)
            return nxt

        mutate_consolidation_entry(cfg, _record)
        return {
            "triggered": True,
            "reason": reason,
            "count": leaf_count,
            "task_ids": task_ids,
        }
    except Exception as err:
        logger.debug("[everos] consolidation check failed (ignored): %s", err)
        return {"triggered": False, "reason": "error", "error": str(err)}
