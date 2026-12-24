"""Pure privacy transitions. No clock, local files, service or host dependencies."""

from __future__ import annotations

from typing import Literal

from ...ports.memory import Record


def transition(
    state: Record, action: Literal["off", "on", "confirm"], now_ms: float
) -> tuple[str, Record]:
    if action == "on":
        if state.get("target_paused"):
            return "switch_required", state
        if state["upload"]:
            return "already_on", state
    updated = dict(
        state, privacy_gen=state["privacy_gen"] + 1, resume_at=now_ms, await_next=True
    )
    if action == "confirm":
        updated["connection_since"] = now_ms
    else:
        updated["upload"] = action == "on"
    return action, updated


def switch_notice(state: Record) -> Record | None:
    if (
        state["upload"]
        and state.get("target_paused")
        and state.get("notified") != state["privacy_gen"]
    ):
        return dict(state, notified=state["privacy_gen"])
    return None


def private_resume(state: Record) -> Record:
    """An unreadable parent must never implicitly reactivate automatic recording or team tools."""
    updated = dict(
        state,
        upload=False,
        destination="personal",
        initial_project=None,
        await_next=True,
    )
    updated.pop("project_id", None)
    return updated
