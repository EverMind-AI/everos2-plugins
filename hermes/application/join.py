"""Select the requested endpoint, then recheck the identity under lock before redemption."""

from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from ..core.connection.addresses import normalize_url
from ..core.connection.bindings import same_snapshot
from ..core.connection.selection import ConnectionFacts, decide_connection
from ..ports.client import DEFAULT_TIMEOUT_S, ClientConfig, EverosError
from ..ports.onboarding import (
    BrowserLogin,
    InvitationError,
    Onboarding,
    Redemption,
)
from .approvals import held_request
from .interaction import run_offer_switch, run_request_review
from .join_transaction import JoinBlockedError, JoinTransaction, service_revision
from .pairing import run_begin_login, run_pairing_status
from .preview import ProjectConfirmation, run_preview_application
from .redemption import run_redeem_code
from .verification import run_after_join


def _blocked_join(reason: str, *, submitted: bool = False) -> dict[str, Any]:
    why = {
        "changed": "Your connection or the selected target changed.",
        "preview_required": "Review the invitation first.",
    }.get(reason, "The connection request is no longer valid.")
    guidance = (
        "The request was already sent. Your current connection was kept. Check the original request. Do not resubmit."
        if submitted
        else "Nothing was submitted. Check your current connection before trying again."
    )
    return {"ok": False, "message": f"EverOS: {why} {guidance}"}


def run_redeem_invite(
    ports: Onboarding,
    /,
    *,
    raw_code: str,
    review: bool = False,
    confirm_project: Callable[[str, str, str, bool], bool] | None = None,
    offer_switch: bool = False,
    invitation_session: str | None = None,
    action: str = "join",
    expected_target: str | None = None,
    expected_project: str | None = None,
    decision: dict[str, Any] | None = None,
    url: str | None = None,
    name: str | None = None,
    email: str | None = None,
    force: bool = False,
    config: ClientConfig | None = None,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
    timeout: float = DEFAULT_TIMEOUT_S,
) -> dict[str, Any]:
    e = env if env is not None else os.environ
    cfg = config or ports.local.profiles.inspect_client_config(e)
    # Only the host's primary interactive session may offer a choice.
    # Tool arguments never decide whether to switch.
    interactive = (
        offer_switch
        and review
        and not cfg.independent
        and not force
        and not ports.local.pinned(e)
    )
    if (
        action not in ("join", "join_only", "inspect")
        or not isinstance(raw_code, str)
        or any(
            value is not None and not ports.service.safe_label(value)
            for value in (expected_target, expected_project)
        )
    ):
        return {"ok": False, "message": "Check the action and target."}
    expected = {
        k: v.strip()
        for k, v in {"target": expected_target, "project": expected_project}.items()
        if v
    }
    application = {
        "invitation_session": invitation_session,
        "name": name,
        "expected_target": expected_target,
        "expected_project": expected_project,
        "action": action,
    }
    if action == "join" and raw_code.strip() == "connections":
        if (
            not interactive
            or cfg.profile_error
            or (run_pairing_status(ports, cfg) or {}).get("connection")
            in ("pending", "unverified")
        ):
            return {
                "ok": False,
                "message": "Finish any pending request or check your current connection first. Nothing changed.",
            }
        return run_request_review(ports, cfg, "", "", "", e, choose=True)
    if cfg.profile_error or (cfg.needs_approval and not interactive):
        return {"ok": False, "message": ports.host.onboarding(cfg)}
    if action != "inspect" and (e.get("EVEROS_KEY") or "").strip():
        return {
            "ok": False,
            "message": "EVEROS_KEY overrides your saved connections. Unset it before joining. Nothing changed.",
        }
    text = raw_code.strip()
    try:
        endpoints = ports.service.request_endpoints(e, text, cfg.url, url)
    except ValueError:
        return {"ok": False, "message": "Check the selected service configuration."}
    if text == "connect" and not cfg.url and not url:
        return {
            "ok": False,
            "data": {"status": "choose_target"},
            "message": ports.service.connection_entry(None, *endpoints)[1],
        }
    raw_code = ports.service.connection_input(raw_code, cfg.url, endpoints)
    if raw_code is None:
        return {
            "ok": False,
            "data": {"status": "identity_required"},
            "message": "Use Settings → Assistant connections on the selected service to generate a private one-time personal code.",
        }
    try:
        request = ports.service.resolve_access(
            raw_code,
            endpoints,
            configured=ports.service.configured_endpoints(e),
            current=cfg.url,
            explicit=url,
            pinned=e.get("EVEROS_URL"),
            normalize_url=normalize_url,
        )
    except InvitationError as error:
        return {"ok": False, "message": str(error)}
    if action != "join" and (
        not review
        or (isinstance(request, BrowserLogin) and request.sign_in)
        or (isinstance(request, Redemption) and request.access.device)
    ):
        return {"ok": False, "message": "Use an original invitation."}
    if action == "inspect" or (
        action == "join_only" and cfg.url and cfg.url != request.target
    ):
        try:
            if isinstance(request, BrowserLogin):
                local = (
                    cfg
                    if request.target == cfg.url
                    else replace(cfg, url=None, key=None)
                )
                return run_begin_login(
                    ports,
                    request.target,
                    request.code,
                    local,
                    e,
                    invitation_session=invitation_session,
                    action=action,
                    expected=expected,
                )
            return run_preview_application(
                ports,
                cfg,
                request,
                env=e,
                invitation_session=invitation_session,
                timeout=timeout,
                action=action,
                expected=expected,
                name=name,
            )
        except (EverosError, OSError, ValueError):
            return {
                "ok": False,
                "message": "Could not verify the invitation. Nothing submitted.",
            }
    facts = ConnectionFacts(
        saved=None if force else cfg.url,
        target=request.target,
        has_key=bool(cfg.key),
        pending=bool(cfg.needs_approval),
        can_choose=interactive,
        invitation=raw_code.strip() != "connect",
        browser_pair=isinstance(request, BrowserLogin),
        requires_review=review
        and isinstance(request, Redemption)
        and not request.access.device
        and not force,
    )
    revision = service_revision(ports, e, request.target) if request.target else None
    step = decide_connection(facts)
    verified: dict[str, Any] = {}
    if step.next == "verify":
        status = ports.service.credential_status(
            cfg, cfg.url, timeout, verified=verified
        )
        latest = ports.local.profiles.inspect_client_config(
            e, independent=cfg.independent
        )
        facts = replace(
            facts,
            credential=status,
            current=same_snapshot(latest, cfg)
            and service_revision(ports, e, request.target) == revision,
        )
        step = decide_connection(facts)
    if step.action == "REUSE" and cfg.url and cfg.key:
        return {
            "ok": True,
            "data": {
                **ports.service.public(
                    {
                        "server": cfg.url,
                        "subject_id": verified["subject"]["id"],
                        "space_id": verified.get("space_id"),
                    },
                    "joined",
                ),
                "key_reused": True,
            },
            "message": run_after_join(
                ports, cfg.url, cfg.key, verified, ports.host.language(cfg.lang, e)
            ),
        }
    if step.next == "choose" and step.target:
        return run_offer_switch(
            ports, cfg, step.target, request.code, e, application=application
        )
    if step.next == "blocked":
        if step.reason == "changed":
            return _blocked_join(step.reason)
        if cfg.needs_approval:
            return {"ok": False, "message": ports.host.onboarding(cfg)}
        return {
            "ok": False,
            "message": {
                "pending_approval": ports.host.hints["pending"],
                "management": ports.host.hints["owner"],
                "different_target": ports.host.hints["add_here"],
            }.get(
                step.reason,
                "Check the service address and VPN before retrying. Your connection is unchanged.",
            ),
        }
    if isinstance(request, BrowserLogin):
        if request.sign_in and not ports.service.explicit_sign_in(raw_code):
            can_pair, hint = ports.service.connection_entry(cfg.url, *endpoints)
            if not can_pair:
                return {"ok": False, "message": hint}
        if expected_project and ports.service.membership_only(request.code):
            return {
                "ok": False,
                "message": "An ordinary invitation cannot grant project access.",
            }

    def checked(
        confirmed: ProjectConfirmation | None = None,
    ) -> dict[str, Any] | ProjectConfirmation:
        current = ports.local.profiles.inspect_client_config(
            e, independent=cfg.independent
        )
        if current.needs_approval or current.profile_error:
            return {"ok": False, "message": ports.host.onboarding(current)}
        if not same_snapshot(current, cfg) or (
            revision and service_revision(ports, e, request.target) != revision
        ):
            return _blocked_join("changed")
        if isinstance(request, BrowserLogin):
            return run_begin_login(
                ports,
                request.target,
                request.code,
                cfg,
                e,
                invitation_session=invitation_session,
                action=action,
                expected=expected,
            )
        target_url, code, access, invite, _ = request
        if revision is None:
            return {"ok": False, "message": "Check the selected service configuration."}
        transaction = JoinTransaction(ports, cfg, e, target_url, revision, facts)
        preview = {}
        if not access.device:
            prior = held_request(ports, cfg, target_url, code)
            if prior:
                return prior
        if step.next == "review":
            preview = run_preview_application(
                ports,
                cfg,
                request,
                env=e,
                invitation_session=invitation_session,
                timeout=timeout,
                action=action,
                expected=expected,
                name=name,
                confirm_requested=confirm_project is not None,
                confirmed=confirmed,
                transaction=transaction,
            )
            if "confirmation" in preview:
                return preview["confirmation"]
            if "ok" in preview:
                return preview
        with transaction.once(code):
            return run_redeem_code(
                ports,
                cfg,
                target_url,
                code,
                access,
                invite,
                force,
                name,
                email,
                cwd,
                e,
                timeout,
                preview.get("decision", decision),
                preview,
                transaction,
            )

    try:
        result = checked()
        if isinstance(result, ProjectConfirmation):
            # Older hosts can veto. Never wait for user input with the join lock held.
            if (
                confirm_project is None
                or confirm_project(
                    result.target, result.member, result.project, result.approval
                )
                is not True
            ):
                return {
                    "ok": False,
                    "message": "No confirmation in this session. Nothing was submitted.",
                }
            result = checked(result)
            if isinstance(result, ProjectConfirmation):
                return {
                    "ok": False,
                    "message": "The invitation changed. Nothing was submitted.",
                }
        if result.pop("_choose_identity", False) and interactive:
            return run_offer_switch(
                ports, cfg, request.target, request.code, e, application=application
            )
        return result
    except JoinBlockedError as error:
        return _blocked_join(error.reason, submitted=error.submitted)
    except (EverosError, ValueError, OSError):
        return {
            "ok": False,
            "message": "EverOS: could not finish connecting. Check everos status before retrying.",
        }
