"""Verify the identity, requested scope and invitation before offering follow-ups."""

from __future__ import annotations

from typing import Any

from ...ports.client import ClientConfig
from ..connection.identity import valid_subject_id
from ..memory.scope import valid_scope

_valid_scope = valid_scope


def _verified(cfg: ClientConfig, identity: dict[str, Any]) -> bool:
    subject = identity.get("subject") if isinstance(identity, dict) else None
    actual = subject.get("id") if isinstance(subject, dict) else None
    return bool(
        valid_subject_id(actual)
        and identity.get("management", False) is False
        and (not cfg.subject or cfg.subject == actual)
        and (not cfg.space_id or cfg.space_id == identity.get("space_id"))
    )


def relevant_invitation(
    cfg: ClientConfig,
    joined: dict[str, Any],
    current_project: str | None,
    *,
    continuing: bool,
) -> bool:
    project_id = joined.get("project_id")
    return not (
        not cfg.connected
        or joined.get("status") != "joined"
        or joined.get("server") != cfg.url
        or joined.get("already_joined")
        or current_project
        and (project_id or not continuing)
        and current_project != project_id
    )
