"""Authorize only complete new turns when a session crossed a privacy boundary."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any, NamedTuple


class MessageEvidence(NamedTuple):
    starts_turn: bool
    timestamp_ms: float | None
    summary: bool


def history_boundary(state: Mapping[str, Any], *, explicit: bool) -> float:
    """A user's explicit sync can include an off interval, never a target change."""
    return max(
        state.get("connection_since", 0),
        state.get("deleted_at", 0) if explicit else state.get("resume_at", 0),
    )


def authorized_start(rows: Iterable[MessageEvidence], since: float) -> int | None:
    """Keep the suffix with a verified user turn and no stale or undated content."""
    start = None
    for index, row in enumerate(rows):
        if row.summary or row.timestamp_ms is None or row.timestamp_ms <= since:
            start = None
        elif row.starts_turn and start is None:
            start = index
    return start


def new_turn_after_deletion(
    state: Mapping[str, Any],
    *,
    rotating: bool,
    original_ids: Iterable[str],
    previous_id: str | None,
    user_time: float | None,
    current_input: bool,
    live_content: bool,
) -> bool:
    """Old messages are never new merely because the destination ID changed."""
    aliases = state.get("aliases", {})
    if rotating:
        known = state["sent"].keys() | state["pending"].keys()
        if any(aliases.get(mid, mid) in known for mid in original_ids):
            return False
    deleted_at = state.get("deleted_at")
    if deleted_at and user_time is not None:
        return user_time > deleted_at
    if not current_input:
        return False
    # Legacy hosts without timestamps can prove a new event by extending a
    # confirmed transcript. A content-only callback cannot prove this after
    # restarting on the replacement ID.
    if previous_id and aliases.get(previous_id, previous_id) in state["sent"]:
        return True
    return live_content or (rotating and not deleted_at and previous_id is None)
