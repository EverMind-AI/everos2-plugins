"""Only confirmed writes, active permissions and observed recalls establish runtime status."""

from __future__ import annotations

from typing import Any

from ..connection.sessions import session_id_for
from .scope import memory_policy


def _search_timed_out(found: dict[str, Any]) -> bool:
    meta = found.get("meta")
    if not isinstance(meta, dict):
        meta = {}
    truncated = meta.get("truncated") or found.get("truncated")
    degraded = meta.get("degraded", found.get("degraded"))
    return (isinstance(truncated, dict) and truncated.get("by") == "time") or (
        isinstance(degraded, list) and "deadline" in degraded
    )


def _observed_capture(response: Any, session: str) -> bool:
    """Only AppendOut proves a turn reached this session. Extraction may be deferred."""
    return (
        isinstance(response, dict)
        and response.get("session_id") == session_id_for(session)
        and type(response.get("last_seq")) is int
        and response["last_seq"] > 0
    )


def _recording_evidence(
    state: dict[str, Any],
    scope: dict[str, Any] | None,
    projects: list[dict[str, Any]],
    project_id: str | None,
    *,
    capture: bool,
    recall: bool,
) -> dict[str, str]:
    """Current permissions take priority over observations from earlier turns."""
    known = (
        project_id is not None
        or "initial_project" in state
        or state["destination"] == "personal"
    )
    if not state.get("upload", True) or state.get("recording_pause"):
        return {"capture": "paused", "recall": "paused"}
    if known:
        if scope is None:
            return {"capture": "paused", "recall": "paused"}
        policy = memory_policy(scope, projects, project_id)
        return {
            "capture": "paused"
            if not policy["can_capture"]
            else ("observed_in_session" if capture else "not_verified"),
            "recall": "paused"
            if not policy["can_recall"]
            else ("observed_in_session" if recall else "not_verified"),
        }
    return {
        "capture": "observed_in_session" if capture else "not_verified",
        "recall": "observed_in_session" if recall else "not_verified",
    }


def _work_recall_capable(status: dict[str, Any], tier: str = "medium") -> bool:
    if not status.get("ok"):
        return False
    raw = status.get("raw") or {}
    strategies = (
        raw.get("strategies") if isinstance(raw.get("strategies"), list) else []
    )
    return (
        tier == "light"
        or ("recall.multiround" if tier == "heavy" else "agent_memory.recall")
        in strategies
    )
