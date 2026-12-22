"""Resolve a verified project and keep an approved write plan tied to it."""

from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any

_ACTIONS = [
    "list",
    "create",
    "check",
    "browse",
    "select",
    "preview",
    "sync",
    "status",
    "pause",
]


class WorkspaceError(Exception):
    """Only safe, local instructions may be returned to the model."""


def select_project(
    projects: list[dict[str, Any]],
    matched: list[dict[str, Any]],
    name: str,
    args: dict[str, str],
) -> dict[str, Any]:
    candidates = matched or [p for p in projects if p["name"] == name]
    if len(candidates) > 1 or (
        matched and args.get("name") and matched[0]["name"] != name
    ):
        raise WorkspaceError(
            "Ambiguous or conflicting project. Check this repository's location."
        )
    project = candidates[0] if candidates else {"name": name}
    pid = project.get("id")
    if args.get("project_id") and pid != args["project_id"]:
        raise WorkspaceError("Project and workspace must match.")
    return project


def review_plan(
    identity: dict[str, Any],
    key: str,
    args: dict[str, str],
    plan: dict[str, Any],
    config: dict[str, Any] | None,
    *,
    approved: str | None = None,
) -> dict[str, Any] | None:
    payload = json.dumps([identity, args.get("action"), plan, config], sort_keys=True)
    token = hmac.new(key.encode(), payload.encode(), hashlib.sha256).hexdigest()[:24]
    confirm = args.get("confirm")
    if confirm is not None and confirm != token:
        raise WorkspaceError("Target or plan changed. Review again.")
    if approved is None:
        return {**identity, "plan": plan, "confirm": token}
    if approved != token or confirm != token:
        raise WorkspaceError("Target or plan changed. Review again.")
    return None
