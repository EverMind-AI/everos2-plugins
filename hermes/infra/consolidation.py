"""Bounded local consolidation state, lock recovery and atomic updates."""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import re
import secrets
import time
from pathlib import Path
from typing import Any

from ..core.memory.consolidation import _parse_iso_ms
from ..ports.client import ClientConfig
from ..ports.memory import Change, Record

logger = logging.getLogger(__name__)

_MAX_CONNECTIONS = 16
_LOCK_TIMEOUT_S = 0.15
_CORRUPT_LOCK_REAP_S = 60.0


def connection_key(cfg: ClientConfig) -> str | None:
    """Stable connection key matching JS `state.js:connectionKey`."""
    if not cfg.url and not cfg.key:
        return None
    key_tag = hashlib.sha256(cfg.key.encode()).hexdigest()[:12] if cfg.key else None
    parts = [cfg.url or None, cfg.profile or "default", cfg.subject or None, key_tag]
    if cfg.space_id:
        parts.append(cfg.space_id)
    return json.dumps(parts, separators=(",", ":"), ensure_ascii=False)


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
        fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            output.write(payload)
            output.flush()
            os.fsync(output.fileno())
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
    cfg: ClientConfig, mutator: Change, *, stage: str = "update"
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


class FileConsolidationStore:
    """Keep scheduling state scoped to one connection and shared with JS plugins."""

    def __init__(self, cfg: ClientConfig) -> None:
        self._cfg = cfg

    def read(self) -> Record:
        return read_consolidation_entry(self._cfg)

    def mutate(self, change: Change, *, stage: str) -> tuple[bool, Record]:
        return mutate_consolidation_entry(self._cfg, change, stage=stage)

    def backoff(self) -> bool:
        path = consolidate_state_path(self._cfg)
        return path is not None and time.monotonic() < _storage_retry.get(path, 0)

    retry_delay = staticmethod(_retry_delay)
