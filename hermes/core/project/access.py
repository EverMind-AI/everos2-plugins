"""Authorize only from the verified membership and recording facts."""

from __future__ import annotations

from typing import Any, Literal

from ..connection.identity import valid_subject_id


def valid_memberships(identity: dict[str, Any]) -> bool:
    """One complete snapshot is required before relying on any project role."""
    if (
        not isinstance(identity, dict)
        or identity.get("management", False) is not False
        or not isinstance(identity.get("projects"), list)
        or identity.get("has_more")
        or identity.get("next_cursor")
    ):
        return False
    seen = set()
    for row in identity["projects"]:
        if (
            not isinstance(row, dict)
            or not valid_subject_id(row.get("id"))
            or row["id"] in seen
            or row.get("access") not in ("admin", "member", "viewer")
        ):
            return False
        seen.add(row["id"])
    return True


def project_access(identity: dict[str, Any], project: str | None) -> str | None:
    """Access comes from the authenticated project list, not a link caption."""
    if (
        not isinstance(project, str)
        or not project.strip()
        or not valid_memberships(identity)
    ):
        return None
    return next(
        (
            row["access"]
            for row in identity["projects"]
            if row["id"] == project and not row.get("archived_at")
        ),
        None,
    )


def recording_pause(
    data: object,
) -> Literal["paused", "pending_approval", "unverified"] | None:
    """Only a literal false from a well-formed check permits personal fallback."""
    if not (
        isinstance(data, dict)
        and set(data) <= {"pause", "pending_approval"}
        and type(data.get("pause")) is bool
        and type(data.get("pending_approval", False)) is bool
    ):
        return "unverified"
    if data.get("pending_approval"):
        return "pending_approval" if data["pause"] else "unverified"
    return "paused" if data["pause"] else None
