"""Bind a trusted choice to the account and settings actually shown."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from ..core.onboarding.decisions import recording_choice
from ..core.onboarding.followup import _valid_scope, _verified
from ..ports.client import ClientConfig, EverosError
from ..ports.interaction import Interaction
from ..ports.onboarding import (
    Onboarding,
)
from .interaction import incomplete_choice


def run_choose_recording(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    args: dict[str, Any],
    ask: Interaction,
    *,
    active: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Bind the choice to the exact account and settings that the person saw."""
    unavailable = {
        "ok": False,
        "message": "Check current identity and memory settings in EverOS.",
    }
    if (
        not cfg.connected
        or cfg.profile_error
        or cfg.needs_approval
        or (active is not None and not active())
        or set(args) != {"setting"}
        or args["setting"] not in ("outside_projects", "writable_projects")
    ):
        return unavailable
    client = ports.service.client(cfg.url, cfg.key)
    try:
        identity = client.identity()
        if not _verified(cfg, identity):
            return unavailable
        scope = ports.service.read_scope(client)
        plan = recording_choice(args["setting"], scope)
        if plan.action == "BLOCK":
            return unavailable
        outside = args["setting"] == "outside_projects"
        if plan.action == "REUSE":
            return {
                "ok": True,
                "message": "All matching writable projects are already eligible.",
            }
        details, action, update = ports.host.recording_prompt(
            cfg, identity, scope, outside=outside
        )
        if (
            ports.service.includes_credential(details)
            or cfg.key in details
            or update != {plan.setting: plan.value}
        ):
            return unavailable
        choice = ask(details, action)
        if choice is not True and choice != "accept":
            reason = recording_choice(
                args["setting"],
                scope,
                choice=choice if choice is not None else "unanswered",
            ).reason
            if reason == "cancelled":
                return {"ok": True, "status": reason, "message": "Nothing changed."}
            if reason == "changed":
                return {**unavailable, "status": reason}
            if pending := incomplete_choice(reason):
                return pending
            return {
                "ok": False,
                "status": "unsupported",
                "message": "This session cannot confirm a change. Use automatic memory settings in EverOS. Nothing changed.",
            }
        current = ports.local.profiles.inspect_client_config()
        if current != cfg or not current.connected:
            return {**unavailable, "status": "changed"}
        checked = client.identity()
        unchanged = (
            _verified(current, checked)
            and checked["subject"]["id"] == identity["subject"]["id"]
            and checked.get("space_id") == identity.get("space_id")
            and ports.service.read_scope(client) == scope
            and ports.local.profiles.inspect_client_config() == current
            and (active is None or active())
        )
        decision = recording_choice(
            args["setting"], scope, choice=choice, current=unchanged
        )
        if decision.action != "COMMIT":
            return {**unavailable, "status": decision.reason}
        ports.service.change_scope(client, decision.update)
        after = ports.service.read_scope(client)
        if (
            not _valid_scope(after)
            or ports.local.profiles.inspect_client_config() != current
            or (outside and after["project_ids"] != scope["project_ids"])
            or (not outside and after["outside_projects"] != scope["outside_projects"])
            or outside
            and after.get("outside_projects") != update["outside_projects"]
            or not outside
            and after.get("project_ids", []) is not None
            or ports.service.includes_credential(after)
        ):
            return unavailable
        return {"ok": True, "automatic_memory": after, "history_imported": False}
    except (EverosError, AttributeError, TypeError, ValueError, OSError):
        return unavailable
