"""Never retarget an established, private or in-flight conversation."""

from __future__ import annotations

from typing import Any


def requires_new_session(before: dict[str, Any], project: str) -> bool:
    if before.get("target_paused") or before["destination"] == "personal":
        return True
    selected = before.get("project_id") or before.get("initial_project")
    return bool(
        selected
        and selected != project
        or not selected
        and (
            "project_id" in before
            or before.get("sent")
            or before.get("pending")
            or before.get("personal_confirmed")
        )
    )
