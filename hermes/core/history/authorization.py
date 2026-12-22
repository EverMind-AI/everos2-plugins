"""An explicit sync permits history, never a different person or project."""

from __future__ import annotations

from typing import Any

from ...ports.memory import ControlBlockedError
from ..memory.scope import recording_block, require_unbound_personal
from ..project.destination import initial_destination


def history_destination(
    state: dict[str, Any],
    existing: dict[str, Any] | None,
    scope: dict[str, Any],
    projects: list[dict[str, Any]],
    *,
    personal: bool,
    subject: str,
) -> str | None:
    if state.get("target_paused") or state.get("recording_pause"):
        raise ControlBlockedError("Check the original conversation before syncing.")
    if personal:
        require_unbound_personal(state, existing, subject)
    known, project = initial_destination(state, False, None)
    if state["destination"] == "project" and not project:
        raise ControlBlockedError("The original project is unknown.")
    if existing is not None:
        if (
            existing.get("subject_id", subject) != subject
            or existing.get("id") != state["engine_id"]
            or "project_id" not in existing
            or existing.get("writable", True) is not True
            or known
            and project != existing["project_id"]
        ):
            raise ControlBlockedError("Cannot confirm the original session.")
        project = existing["project_id"]
    elif not known and not personal:
        # An old conversation does not belong to the directory currently open.
        raise ControlBlockedError(
            "Cannot verify the original destination. Review the history before importing it."
        )
    if (
        "project_id" in state
        and project != state["project_id"]
        or state.get("initial_project")
        and state["initial_project"] != project
    ):
        raise ControlBlockedError(
            "This session is already bound and cannot switch in place."
        )
    # The person explicitly requested this sync. The outside-project switch
    # only governs automatic capture. A project's previous limit still applies.
    block = recording_block(scope, projects, project)
    if block and block != "outside":
        raise ControlBlockedError(
            "Current permission or recording scope does not allow this history."
        )
    return project
