"""Verify the requested target and existing membership before choosing the next action."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any

from ..core.onboarding.applications import fields
from ..core.onboarding.invitation import preview_step
from ..core.project.access import project_access
from ..ports.client import ClientConfig
from ..ports.onboarding import (
    Onboarding,
    Redemption,
)
from .approvals import held_request
from .interaction import run_request_review
from .join_transaction import JoinBlockedError, JoinTransaction
from .pairing import run_begin_login
from .verification import run_after_join


@dataclass(frozen=True)
class ProjectConfirmation:
    """Only labels reach the legacy callback. IDs bind its decision to the preview."""

    target: str
    member: str
    project: str
    approval: bool
    project_id: str
    subject_id: str
    space_id: str | None


def run_preview_application(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    request: Redemption,
    *,
    env: dict[str, str],
    timeout: float,
    action: str,
    expected: dict[str, str],
    name: str | None,
    invitation_session: str | None = None,
    confirm_requested: bool = False,
    confirmed: ProjectConfirmation | None = None,
    transaction: JoinTransaction | None = None,
) -> dict[str, Any]:
    """A request to join already authorizes the ordinary same-target case."""
    target, code, access, _, secret = request
    denied = {
        "ok": False,
        "message": "EverOS: could not verify this invitation. Nothing was submitted.",
    }
    mismatch = {
        "ok": False,
        "message": "EverOS: the target or project does not match. Nothing was submitted.",
    }
    login = {
        "ok": False,
        "data": {"status": "identity_required"},
        "message": "Sign in on the original invitation page. A name or email cannot verify identity.",
    }
    inspect = action == "inspect"
    result = ports.service.preview(
        request, cfg, expected, inspect=inspect, timeout=timeout
    )
    if transaction is not None and not transaction.current():
        raise JoinBlockedError("changed")
    if confirmed is not None and result.outcome != "verified":
        return mismatch
    if result.outcome == "mismatch":
        return mismatch
    if result.outcome == "choose_identity":
        return {
            "ok": False,
            "_choose_identity": True,
            "message": ports.host.hints["choose"],
        }
    if result.outcome == "identity_required":
        return login
    if result.outcome == "login":
        if inspect:
            return login
        return run_begin_login(
            ports,
            target,
            code,
            cfg if cfg.url == target else replace(cfg, key=None, url=None),
            env,
            invitation_session=invitation_session,
            action=action,
            expected=expected,
        )
    if result.outcome == "rejected":
        return {**login, "message": ports.host.hints["rejected"]}
    if result.outcome not in ("verified", "legacy"):
        return {
            "ok": False,
            "message": {
                "management": ports.host.hints["owner"],
                "pending_approval": ports.host.hints["pending"],
            }.get(result.outcome, denied["message"]),
        }
    identity, data = result.identity, result.details
    key = cfg.key if cfg.url == target else None
    if not isinstance(secret, str):
        return denied
    if inspect:
        return {
            "ok": True,
            "data": {
                **ports.service.public(
                    {**data, "server": target}, data.get("status", "available")
                ),
                "require_approval": data["require_approval"],
            },
            "message": "Invitation preview only. Nothing submitted.",
        }
    if action == "join_only" and not key:
        return {
            "ok": True,
            "pending": True,
            "data": {"status": "web_only", "submitted": False},
            "message": "Join on the original invitation page. This assistant stays unchanged.",
        }
    account = (
        ports.host.display_name(
            identity.get("subject") or {},
            lambda value: (
                ports.service.includes_credential(value) or bool(key and key in value)
            ),
        )
        or "Current account"
    )
    if result.outcome == "legacy":
        return run_request_review(
            ports,
            cfg,
            target,
            code,
            secret,
            env,
            member={"account": account, "legacy": True} if key else None,
        )
    entry = {
        "server": target,
        **({"membership_only": True} if action == "join_only" else {}),
        **({"invitation_session": invitation_session} if invitation_session else {}),
        **access.receipt_fields(),
        "context": ports.local.digest(code),
        **fields(data),
        "space_name": data.get("space_name"),
        "subject_id": (identity.get("subject") or {}).get("id"),
    }
    state = data.get("status", "available")
    role = project_access(identity, data.get("project_id"))

    step = preview_step(
        state,
        has_credential=bool(key),
        has_project=bool(data.get("project_id")),
        has_role=bool(role),
        requires_sign_in=bool(data.get("requires_sign_in")),
        requires_name=bool(data.get("needs_name")),
        valid_name=ports.service.safe_label(name),
    )
    if confirmed is not None and step != "submit":
        return mismatch
    if step == "rejected":
        return {
            "ok": False,
            "message": "Your previous request was declined or revoked. No new request was submitted.",
        }

    if step == "identity":
        return login
    if step == "pending":
        if transaction is None:
            return denied
        with transaction.commit(reviewed=True):
            prior = held_request(ports, cfg, target, code)
            if prior:
                return prior
            ports.local.applications.keep(
                cfg, {**entry, "last_status": "pending_approval"}
            )
        return {
            "ok": True,
            "pending": True,
            "data": ports.service.public(entry, "pending_approval"),
            "message": ports.host.hints["pending"],
        }

    if step == "joined":
        result = {
            **ports.service.public(entry, "joined", role),
            "key_reused": True,
            "already_joined": True,
        }
        return {
            "ok": True,
            "data": result,
            "message": run_after_join(
                ports, target, key, identity, ports.host.language(cfg.lang, env), result
            ),
        }

    if step == "deny":
        return denied
    if step == "review":
        return run_request_review(
            ports,
            cfg,
            target,
            code,
            secret,
            env,
            member={"account": account, "approval": data["require_approval"]}
            if key
            else None,
        )

    if step == "name":
        return {
            "ok": False,
            "data": ports.service.public(entry, "needs_name"),
            "message": "你希望其他项目成员看到什么名字？"
            if ports.host.language(cfg.lang, env)
            else "What display name should other project members see?",
        }
    if confirm_requested and key and access.accepts_form:

        def sensitive(value: str) -> bool:
            return ports.service.includes_credential(value) or key in value

        project = ports.host.display_name({"name": data.get("project_name")}, sensitive)
        if (
            not project
            or not target.isprintable()
            or sensitive(target)
            or not entry.get("subject_id")
        ):
            return denied
        choice = ProjectConfirmation(
            target,
            account,
            project,
            data["require_approval"],
            data["project_id"],
            entry["subject_id"],
            identity.get("space_id"),
        )
        if confirmed is None:
            return {"confirmation": choice}
        if confirmed != choice:
            return mismatch
    return {
        "entry": entry,
        "decision": {
            "display_name": name.strip()
            if name and data.get("needs_name") and not key
            else None,
            "use_all_writable_projects": not key
            and data.get("supports_all_writable_projects") is True,
        },
        "supports_status": data.get("supports_application_status") is True,
        "introduce": action == "join",
    }
