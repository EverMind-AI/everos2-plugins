"""Which current write permissions and existing scope restrictions allow recording."""

from __future__ import annotations

from typing import Any

from ...ports.memory import ControlBlockedError, ProjectBoundError
from ..connection.identity import matches_identity, valid_subject_id
from ..project.access import valid_memberships


def verified_projects(
    identity: dict[str, Any],
    *,
    subject: str | None = None,
    space_id: str | None = None,
) -> list[dict[str, Any]]:
    """A partial or ambiguous membership list cannot prove a personal fallback."""
    if not valid_memberships(identity) or not matches_identity(
        identity, subject, space_id
    ):
        raise ControlBlockedError(
            "Could not verify personal identity and project access"
        )
    return identity["projects"]


def writable(project: dict[str, Any]) -> bool:
    return bool(
        project.get("id")
        and not project.get("archived_at")
        and project.get("access") in ("admin", "member")
    )


def valid_scope(scope: object) -> bool:
    """A missing project list cannot stand for an unrestricted grant."""
    if not isinstance(scope, dict) or type(scope.get("outside_projects")) is not bool:
        return False
    ids = scope.get("project_ids")
    return "project_ids" in scope and (
        ids is None
        or isinstance(ids, list)
        and all(valid_subject_id(pid) for pid in ids)
    )


def recording_block(
    scope: dict[str, Any], projects: list[dict[str, Any]], project_id: str | None
) -> str | None:
    """Only a verified non-project conversation can use the outside opt-in."""
    # Older denial receipts may omit the project list. Treat only an explicit
    # outside denial as such. This cannot authorize a project or auto-capture.
    if (
        project_id is None
        and isinstance(scope, dict)
        and scope.get("outside_projects") is False
        and "project_ids" not in scope
    ):
        return "outside"
    if not valid_scope(scope):
        return "scope"
    if not valid_memberships({"projects": projects}):
        return "identity"
    if project_id is None:
        return None if scope["outside_projects"] else "outside"
    if not any(
        isinstance(p, dict) and p.get("id") == project_id and writable(p)
        for p in projects
    ):
        return "read_only"
    # Even an empty list is a prior restriction. Only the service can lift it.
    previous = scope["project_ids"]
    if previous is not None and project_id not in previous:
        return "excluded"
    return None


def require_unbound_personal(
    state: dict[str, Any], existing: dict[str, Any] | None, subject: str
) -> None:
    """Losing a service record does not unbind a local project or resolve a pause."""
    if state.get("target_paused") or state.get("recording_pause"):
        raise ControlBlockedError(
            "Check the original conversation before changing its destination."
        )
    if (
        state["destination"] == "project"
        or state.get("project_id") is not None
        or state.get("initial_project") is not None
        or existing is not None
        and existing.get("project_id") is not None
    ):
        raise ProjectBoundError(
            "This session is already bound to a project and cannot switch in place."
        )
    if existing is not None and (
        existing.get("subject_id", subject) != subject
        or existing.get("id") != state["engine_id"]
        or "project_id" not in existing
        or existing.get("writable", True) is not True
    ):
        raise ControlBlockedError("Could not confirm the original personal session.")
