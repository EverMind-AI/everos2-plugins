"""Claim a verified project introduction once. Personal-memory advice is a separate decision."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from ..core.memory.scope import writable
from ..core.onboarding.followup import _valid_scope, _verified, relevant_invitation
from ..core.project.access import project_access, valid_memberships
from ..ports.client import ClientConfig, EverosError
from ..ports.onboarding import (
    Onboarding,
)


def joined_context(
    cfg: ClientConfig, project_id: str | None, identity: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Use a freshly verified identity when available, else the original binding."""
    return {
        "server": cfg.url,
        "status": "joined",
        "subject_id": cfg.subject if identity is None else identity["subject"]["id"],
        "space_id": cfg.space_id if identity is None else identity.get("space_id"),
        "project_id": project_id,
    }


def run_welcome(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    joined: dict[str, Any],
    current_project: str | None,
    *,
    continuing: bool = False,
    active: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Only the relevant invitation conversation can consume the optional offer."""
    project_id = joined.get("project_id")
    if (active is not None and not active()) or not relevant_invitation(
        cfg, joined, current_project, continuing=continuing
    ):
        return {}
    result: dict[str, Any] = {}
    client = ports.service.client(cfg.url, cfg.key)
    try:
        if cfg != ports.local.profiles.inspect_client_config():
            return {}
        if project_id and (
            not joined.get("subject_id")
            or not ports.local.applications.awaiting_introduction(cfg, joined)
        ):
            return {}
        identity = client.identity()
        if (
            not _verified(cfg, identity)
            or not valid_memberships(identity)
            or joined.get("subject_id") != identity["subject"]["id"]
            or joined.get("space_id") != identity.get("space_id")
        ):
            return {}
        if continuing and not project_id:
            # A restart may have completed the request outside its original
            # conversation. Only a single outstanding hint is unambiguous.
            candidates = ports.local.applications.introductions(cfg, joined, identity)
            if len(candidates) > 1:
                return {}
            if candidates:
                (project_id,) = candidates
                joined = {**joined, "project_id": project_id}
        if current_project and current_project != project_id:
            return {}
        if project_id and not project_access(identity, project_id):
            return {}
        scope = ports.service.read_scope(client)
        if (
            not _valid_scope(scope)
            or ports.local.profiles.inspect_client_config() != cfg
        ):
            return {}
        if project_id:
            project = next(
                (
                    p
                    for p in identity.get("projects", [])
                    if p.get("id") == project_id and not p.get("archived_at")
                ),
                None,
            )
            if not project:
                return {}
            with ports.local.exclusive(cfg.global_file or cfg.client_config, join=True):
                latest = ports.local.profiles.inspect_client_config()
                if (
                    latest != cfg
                    or (active is not None and not active())
                    or not ports.local.applications.claim_introduction(cfg, joined)
                ):
                    return {}
            result["project_id"] = project_id
            result["project_name"] = ports.host.display_name(
                project,
                lambda value: (
                    ports.service.includes_credential(value) or cfg.key in value
                ),
            )
            result["access"] = project["access"]
            result["introduction"] = (
                "Only in this invitation conversation, introduce this verified project's "
                "purpose, Wiki and recent activity. Cite sources and mention missing information."
            )
            if writable(project):
                result["history"] = (
                    "Offer to review the last five days for this project only. "
                    "Use the import-history guide. Do not scan until consent or import until separate confirmation."
                )
        if (
            scope.get("outside_projects") is False
            and ports.local.profiles.inspect_client_config() == cfg
            and (active is None or active())
            and ports.service.request_offer(client)
        ):
            result["personal_memory"] = (
                "Offer once to save new conversations outside projects as private memory, "
                "for example to remember preferences in other assistants. Shared keys affect all their assistants. "
                "Offer Keep current settings or Turn on. Use everos_recording_settings only on explicit request."
            )
    except (EverosError, OSError, ValueError, AttributeError, TypeError):
        pass
    return result
