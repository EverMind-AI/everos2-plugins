"""Bind a previously unsaved conversation after verifying ownership, anchors and write access."""

from __future__ import annotations

import os
import time
from typing import Any

from ..core.memory.scope import recording_block, verified_projects, writable
from ..core.project.assignment import requires_new_session
from ..ports.client import SHORT_TIMEOUT_S, ClientConfig, EverosError
from ..ports.memory import ResourceMissingError, SessionStore
from .local_links import local_project
from ..ports.onboarding import (
    Onboarding,
)


def run_assign_project(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    controls: SessionStore,
    cwd: str | None,
    args: dict[str, Any],
) -> dict[str, Any]:
    project = args.get("project_id")
    refused = {
        "ok": False,
        "status": "unverified",
        "message": "Could not verify this conversation or project. Nothing changed.",
    }
    bound = {
        "ok": False,
        "status": "start_new_session",
        "message": "Keep this conversation here. Start a new conversation in the requested project without copying this one.",
    }
    if (
        not cfg.connected
        or set(args) != {"project_id"}
        or not isinstance(project, str)
        or not project.strip()
        or project in ("current", "*")
        or ports.service.includes_credential(project)
        or len(project) > 256
        or not ports.host.identified(controls.session_id)
    ):
        return refused
    try:
        before = controls.read()
        if requires_new_session(before, project):
            return bound
        selected = before.get("project_id") or before.get("initial_project")
        if (
            before.get("recording_pause")
            or not selected
            and not (cwd and os.path.isabs(cwd))
        ):
            return refused
        client = ports.service.client(cfg.url, cfg.key)
        identity = client.identity()
        projects = verified_projects(
            identity, subject=cfg.subject, space_id=cfg.space_id
        )
        target = next((p for p in projects if p.get("id") == project), {})
        if not writable(target) or recording_block(
            client.assistant_scope(), projects, project
        ):
            return {
                "ok": False,
                "status": "not_writable",
                "message": "Write access or automatic recording for this project is unavailable.",
            }
        result = {"ok": True, "project_id": project, "recording": "unchanged"}
        if selected:
            return {**result, "status": "already_assigned"}
        try:
            existing = client.get_session(before["engine_id"])
        except ResourceMissingError:
            pass
        else:
            return (
                {**result, "status": "already_assigned"}
                if existing.get("id") == before["engine_id"]
                and existing.get("project_id") == project
                else bound
            )
        anchors = ports.host.resolve_anchors(cwd)
        found, hashes = client.match_anchors(
            anchors,
            {p["id"] for p in projects},
            SHORT_TIMEOUT_S,
        )
        linked = local_project(ports.local, client.url, identity, anchors, found)
        if linked and linked != project:
            return bound
        if found and found != project:
            return bound
        if not found:
            original = before.get("recording_hashes")
            if (
                not hashes
                or original
                and original != hashes
                or client.recording_check(anchor_hashes=hashes, timeout=SHORT_TIMEOUT_S)
                is not None
            ):
                return refused
        with controls.locked() as current:
            latest = ports.local.profiles.inspect_client_config()
            if before != current or latest != cfg:
                return {
                    "ok": False,
                    "status": "changed",
                    "message": "Conversation or account changed. Nothing assigned.",
                }
            current.update(
                destination="project",
                project_id=project,
                initial_project=project,
                privacy_gen=current["privacy_gen"] + 1,
                connection_since=time.time() * 1000,
                await_next=True,
                rebaseline=True,
            )
            current.pop("recording_hashes", None)
            controls.save(current)
        return {
            **result,
            "status": "assigned",
            "message": "Assigned from the next message. Recording settings are unchanged. No history was sent.",
        }
    except (EverosError, OSError, KeyError, TypeError, ValueError, AttributeError):
        return refused
