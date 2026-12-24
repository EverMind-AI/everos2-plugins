"""A fresh checkout cannot retarget an already bound or indeterminate conversation."""

from __future__ import annotations

import hashlib
from typing import Any

from ...ports.memory import ControlBlockedError
from ..connection.sessions import valid_client_id


def embedded_session(
    identity: dict[str, Any], esid: str
) -> tuple[bool, dict[str, Any] | None]:
    """Validate an optional session probe embedded in an identity reply."""
    session = identity.get("session")
    if not isinstance(session, dict):
        return False, None
    status = session.get("status")
    if status == "missing" and session.get("id") == esid:
        return True, None
    if status == "ok":
        pid = session.get("project_id")
        if (
            session.get("id") != esid
            or "project_id" not in session
            or (pid is not None and not valid_client_id(pid))
        ):
            raise ControlBlockedError(
                "Could not verify the original session destination."
            )
        return True, session
    return False, None


def initial_destination(
    state: dict[str, Any], known: bool, expected: str | None
) -> tuple[bool, str | None]:
    if state["destination"] != "auto":
        known = True
        expected = (
            state.get("project_id") if state["destination"] == "project" else None
        )
    elif "initial_project" in state:
        known = True
        expected = state["initial_project"]
    return known, expected


def may_recheck_original(
    state: dict[str, Any], known: bool, expected: str | None
) -> bool:
    hashes = state.get("recording_hashes")
    return bool(
        known
        and expected is None
        and hashes
        and state["destination"] == "auto"
        and "project_id" not in state
        and not state["sent"]
        and not state["pending"]
        and state.get("recording_pause") not in ("paused", "unknown")
        and state.get("rebaseline")
    )


def same_checkout(anchors: list[str], hashes: list[str]) -> bool:
    return hashes == [hashlib.sha256(anchor.encode()).hexdigest() for anchor in anchors]
