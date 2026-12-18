"""Verified facts only. No network, configuration, or host-specific decisions."""

from __future__ import annotations

from typing import Any


def writable(project: dict[str, Any]) -> bool:
    return bool(
        project.get("id")
        and not project.get("archived_at")
        and project.get("access") in ("admin", "member")
    )


def recording_block(
    scope: dict[str, Any], projects: list[dict[str, Any]], project_id: str | None
) -> str | None:
    """Only a verified non-project conversation can use the outside opt-in."""
    if project_id is None:
        return None if scope["outside_projects"] else "outside"
    if not any(p.get("id") == project_id and writable(p) for p in projects):
        return "read_only"
    # Even an empty list is a prior restriction. Only the service can lift it.
    previous = scope["project_ids"]
    if previous is not None and project_id not in previous:
        return "excluded"
    return None
