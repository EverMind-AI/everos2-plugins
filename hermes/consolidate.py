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
        ensure_ascii=False,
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


_storage_retry: dict[Path, float] = {}
_CHECK_LEASE_MS = 45_000


def _retry_delay(failures: int) -> int:
    return (
        min(900_000, 30_000 * 2 ** min(5, failures - 1))
        * (750 + secrets.randbelow(501))
        // 1000
    )


def _valid_entry(entry: Any) -> bool:
    if not isinstance(entry, dict):
        return False
    for k in ("lastWatermarkId", "pendingWatermarkId", "pendingTaskId", "checkToken"):
        if k in entry and (not isinstance(entry[k], str) or not entry[k].strip()):
            return False
    for k in ("pendingSince", "lastConsolidatedAt"):
        if k in entry and _parse_iso_ms(entry[k]) is None:
            return False
    for k in (
        "lastActivityAt",
        "lastCheckedAt",
        "lastFailedAt",
        "updatedAt",
        "checkUntil",
        "retryAt",
        "failures",
    ):
        if k in entry and (type(entry[k]) is not int or not 0 <= entry[k] < 2**53):
            return False
    return True


def _read_raw_store(file_path: Path) -> dict[str, Any]:
    try:
        parsed = json.loads(file_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"connections": {}}
    if (
        not isinstance(parsed, dict)
        or not isinstance(parsed.get("connections"), dict)
        or not all(_valid_entry(v) for v in parsed["connections"].values())
    ):
        raise ValueError("invalid store")
    return parsed


def _write_raw_store(file_path: Path, store: dict[str, Any]) -> None:
    connections = store["connections"]
    ordered = sorted(
        ((k, v) for k, v in connections.items() if isinstance(v, dict)),
        key=lambda kv: kv[1].get("updatedAt") or 0,
        reverse=True,
    )[:_MAX_CONNECTIONS]
    payload = json.dumps({**store, "connections": dict(ordered)}, separators=(",", ":"))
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
    return dict(_read_raw_store(file_path)["connections"].get(key) or {})


def mutate_consolidation_entry(
    cfg: ClientConfig, mutator: Any, *, stage: str = "update"
) -> tuple[bool, dict[str, Any]]:
    path = consolidate_state_path(cfg)
    key = connection_key(cfg)
    if path is None or key is None:
        return False, {}
    lock = None
    try:
        lock = _acquire_lock(path)
        if lock is None:
            logger.debug("consolidation stage=%s ok=false code=locked", stage)
            return False, {}
        store = _read_raw_store(path)
        conns = store["connections"]
        hit = key in conns
        nxt = mutator(dict(conns.get(key, {})))
        if nxt is None:
            return False, {}
        nxt["updatedAt"] = int(time.time() * 1000)
        conns[key] = nxt
        if not re.fullmatch("[a-f0-9]{16}", str(store.get("instance", ""))):
            store["instance"] = secrets.token_hex(8)
        _write_raw_store(path, store)
        _storage_retry.pop(path, None)
        logger.debug(
            "consolidation stage=%s instance=%s hit=%s ok=true",
            stage,
            store["instance"],
            hit,
        )
        return True, nxt
    except (OSError, ValueError, TypeError) as err:
        _storage_retry[path] = time.monotonic() + _retry_delay(1) / 1000
        logger.debug(
            "consolidation stage=%s ok=false code=%s",
            stage,
            getattr(err, "errno", "invalid_store"),
        )
        return False, {}
    finally:
        if lock is not None:
            with contextlib.suppress(OSError):
                lock.unlink()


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

    deadline = time.monotonic() + timeout
    for mem_type in AGENT_LEAF_TYPES:
        cursor: str | None = None
        for _page in range(_MAX_PAGES_PER_TYPE):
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
    client: Everos2Client, entry: dict[str, Any], now_ms: int, timeout: float
) -> str | None:
    if not entry.get("pendingTaskId"):
        return None
    try:
        task = client.get_task(entry["pendingTaskId"], timeout=timeout)
    except EverosError as err:
        if err.status != 404:
            raise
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
    path = consolidate_state_path(cfg)
    if path is not None and time.monotonic() < _storage_retry.get(path, 0):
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

    ok, entry = mutate_consolidation_entry(cfg, claim, stage="claim")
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
                entry["retryAt"] = at_ms + _retry_delay(entry["failures"])
            else:
                entry.pop("failures", None)
                entry.pop("retryAt", None)
            return entry

        saved, _ = mutate_consolidation_entry(cfg, save, stage="finish")
        if not saved:
            return {"triggered": False, "reason": "lost_reservation"}
        return {"triggered": "task_ids" in fields, "reason": reason, **fields}

    try:
        wait = _reconcile_pending_task(client, entry, at_ms, timeout)
        if wait:
            return finish(wait)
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
        if not owns(read_consolidation_entry(cfg)):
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
            pendingSince=_iso_from_ms((ms if ms is not None else at_ms) + 1),
            pendingQueuedAt=at_ms,
        )
        if wm := _max_id(entry.get("lastWatermarkId"), leaf):
            entry["pendingWatermarkId"] = wm
        return finish(reason, count=count, task_ids=task_ids)
    except Exception:
        logger.debug("consolidation check failed, deferring retry")
        return finish("error")
