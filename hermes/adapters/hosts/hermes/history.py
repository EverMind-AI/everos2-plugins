"""Read host-owned transcripts and compression ancestry without a second store."""

from __future__ import annotations

import inspect
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

from ....ports.memory import ControlBlockedError


def read_host_history(session_id: str, hermes_home: str = "") -> list[dict[str, Any]]:
    """Read Hermes' own durable transcript, including compacted display history."""
    from hermes_state import SessionDB

    db = SessionDB(
        Path(hermes_home) / "state.db" if hermes_home else None, read_only=True
    )
    try:
        return _read_conversation(db, session_id)
    finally:
        db.close()


def _is_sqlite_busy(error: BaseException) -> bool:
    if not isinstance(error, sqlite3.OperationalError):
        return False
    msg = str(error).lower()
    return "locked" in msg or "busy" in msg


def read_host_compression_ancestors(
    session_id: str, hermes_home: str = ""
) -> list[str]:
    """Follow only Hermes' verified compression edges, never branch/reset/delegate edges."""
    try:
        from hermes_state import SessionDB
    except ImportError:
        # Standalone plugin contract tests do not load the host SDK.
        return []
    db_path = Path(hermes_home) / "state.db" if hermes_home else None
    for attempt in range(3):
        db = None
        try:
            db = SessionDB(db_path, read_only=True)
            return _compression_ancestors(db, session_id)
        except sqlite3.OperationalError as err:
            if not _is_sqlite_busy(err) or attempt == 2:
                raise
            time.sleep(0.05 * (attempt + 1))
        finally:
            if db is not None:
                db.close()
    return []


def _compression_ancestors(db: Any, session_id: str) -> list[str]:
    ancestors = []
    seen = {session_id}
    child = db.get_session(session_id)
    while child and child.get("parent_session_id"):
        parent_id = child["parent_session_id"]
        if not isinstance(parent_id, str) or not parent_id.strip():
            raise ControlBlockedError("Hermes returned an unreadable session lineage")
        if parent_id in seen:
            raise ControlBlockedError("Hermes returned a cyclic session lineage")
        raw = child.get("model_config")
        config = json.loads(raw) if isinstance(raw, str) and raw else (raw or {})
        if not isinstance(config, dict):
            raise ControlBlockedError("Hermes returned an unreadable session lineage")
        if child.get("source") == "tool" or any(
            config.get(key) == parent_id
            for key in ("_branched_from", "_delegate_from", "_reset_from")
        ):
            break
        parent = db.get_session(parent_id)
        if parent is None or parent.get("end_reason") != "compression":
            break
        ancestors.append(parent_id)
        seen.add(parent_id)
        child = parent
    return ancestors


def _read_conversation(db: Any, session_id: str) -> list[dict[str, Any]]:
    """Read the current session and only the verified compression chain."""
    if not session_id or db.get_session(session_id) is None:
        raise ControlBlockedError(
            "EverOS: this session is not present in Hermes' local history; nothing was synced."
        )
    read = db.get_messages_as_conversation
    parameters = inspect.signature(read).parameters
    # Older SDKs can read a single session but cannot opt out of an
    # automatic ancestor walk. Never request another segment on those SDKs.
    options = {
        "include_compacted": True,
        "include_row_ids": True,
        "include_ancestors": False,
    }
    if not any(
        param.kind == inspect.Parameter.VAR_KEYWORD for param in parameters.values()
    ):
        options = {key: value for key, value in options.items() if key in parameters}
    chain = (
        _compression_ancestors(db, session_id)
        if "include_ancestors" in parameters
        else []
    )
    conversation: list[dict[str, Any]] = []
    for segment in [*reversed(chain), session_id]:
        rows = read(segment, **options)
        for row in rows:
            if not isinstance(row, dict):
                raise ControlBlockedError("Hermes returned an unreadable history row.")
            if row.get("session_id", segment) == segment:
                conversation.append(row)
    return conversation
