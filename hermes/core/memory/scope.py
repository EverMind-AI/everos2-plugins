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


_PROJECT_MODES = frozenset({"collab", "readonly", "off"})


def valid_scope(scope: object) -> bool:
    """Validate Subject-level automatic memory preferences."""
    if not isinstance(scope, dict) or type(scope.get("outside_projects")) is not bool:
        return False
    modes = scope.get("project_modes")
    if not isinstance(modes, dict):
        return False
    return all(
        valid_subject_id(pid) and mode in _PROJECT_MODES for pid, mode in modes.items()
    )


def effective_project_mode(scope: dict[str, Any], project: dict[str, Any]) -> str:
    """Resolve one project's effective mode, capped by live membership access."""
    if not project or project.get("archived_at"):
        return "off"
    explicit = scope.get("project_modes", {}).get(project.get("id"))
    if not writable(project):
        return "off" if explicit == "off" else "readonly"
    return explicit if explicit in _PROJECT_MODES else "collab"


def memory_policy(
    scope: dict[str, Any], projects: list[dict[str, Any]], project_id: str | None
) -> dict[str, Any]:
    """Compute recall vs capture permissions independently for project & non-project folders."""
    if not valid_scope(scope):
        return {
            "can_recall": False,
            "can_capture": False,
            "mode": None,
            "reason": "scope",
        }
    if not valid_memberships({"projects": projects}):
        return {
            "can_recall": False,
            "can_capture": False,
            "mode": None,
            "reason": "identity",
        }
    if project_id is None:
        if scope["outside_projects"]:
            return {
                "can_recall": True,
                "can_capture": True,
                "mode": "personal",
                "reason": None,
            }
        return {
            "can_recall": False,
            "can_capture": False,
            "mode": "off",
            "reason": "outside",
        }
    proj = next(
        (
            p
            for p in projects
            if isinstance(p, dict)
            and p.get("id") == project_id
            and not p.get("archived_at")
        ),
        None,
    )
    if proj is None:
        return {
            "can_recall": False,
            "can_capture": False,
            "mode": "off",
            "reason": "read_only",
        }
    mode = effective_project_mode(scope, proj)
    if mode == "collab":
        return {
            "can_recall": True,
            "can_capture": True,
            "mode": "collab",
            "reason": None,
        }
    if mode == "readonly":
        return {
            "can_recall": True,
            "can_capture": False,
            "mode": "readonly",
            "reason": "read_only",
        }
    return {
        "can_recall": False,
        "can_capture": False,
        "mode": "off",
        "reason": "project_off",
    }


def recording_block(
    scope: dict[str, Any], projects: list[dict[str, Any]], project_id: str | None
) -> str | None:
    """Capture-side block reason (None when automatic capture is allowed)."""
    return memory_policy(scope, projects, project_id)["reason"]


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
