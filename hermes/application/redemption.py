"""Submit an invitation once with the selected identity and preserve recovery proof on response loss."""

from __future__ import annotations

import secrets
from typing import Any

from ..core.connection.addresses import normalize_url
from ..ports.client import ClientConfig, EverosError
from ..ports.onboarding import (
    Access,
    Onboarding,
)
from .approvals import held_request
from .delivery import run_deliver_credential
from .join_transaction import JoinTransaction
from .pairing import run_begin_login
from .rejection import run_rejected_invitation
from .verification import run_after_join, run_check_saved_identity


def run_redeem_code(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    target_url: str,
    code: str,
    access: Access,
    invite: str | None,
    force: bool,
    name: str | None,
    email: str | None,
    cwd: str | None,
    e: dict[str, str],
    timeout: float,
    decision: dict[str, Any] | None,
    preview: dict[str, Any],
    transaction: JoinTransaction,
) -> dict[str, Any]:
    device = access.device
    _, profiles = ports.local.profiles.read_profiles(cfg.client_config)
    saved_profile = profiles.get(cfg.profile) or {}
    saved_url = normalize_url(saved_profile.get("url"))
    if saved_url and saved_profile.get("key") and saved_url != target_url and not force:
        return {
            "ok": False,
            "message": (
                f"EverOS: already connected to {saved_url}. This invitation is for {target_url}. Refusing to overwrite silently. "
                + ports.host.hints["add_here"]
            ),
        }

    if (
        not preview
        and access.accepts_form
        and cfg.key
        and normalize_url(cfg.url) == target_url
    ):
        problem = run_check_saved_identity(
            ports, cfg, target_url, timeout, access=access
        )
        if problem:
            return {
                "ok": False,
                "message": problem,
                "_choose_identity": problem == ports.host.hints["choose"],
            }
    saved_device = bool(
        device
        and cfg.key
        and cfg.key == saved_profile.get("key")
        and saved_url == target_url
    )
    verified: dict[str, Any] = {}
    zh = ports.host.language(cfg.lang, e)
    if saved_device and saved_profile.get(
        "device_receipt"
    ) == ports.local.device_receipt(cfg.key, code):
        existing = {
            "subject_id": cfg.subject,
            "space_id": cfg.space_id,
            "kind": "device",
            "status": "joined",
            "key_reused": True,
        }
        if not ports.service.verify_exchange(
            access,
            target_url,
            existing,
            cfg.key,
            timeout=timeout,
            verified=verified,
        ):
            return {
                "ok": False,
                "message": "EverOS: could not verify the saved connection. No credentials were changed.",
            }
        return {
            "ok": True,
            "data": existing,
            "message": run_after_join(ports, target_url, cfg.key, verified, zh),
        }
    body: dict[str, Any] = {"code": code}
    if not access.project_claim:
        body["device_name"] = ports.host.device_name()
    if decision is not None:
        if decision.get("display_name"):
            body["display_name"] = decision["display_name"]
        if decision.get("outside_projects") is True:
            body["outside_projects"] = True
        if decision.get("use_all_writable_projects") is True:
            body["use_all_writable_projects"] = True
    elif access.accepts_form:
        display_name = (name or "").strip() or ports.host.user_name(cwd)
        resolved_email = (email or "").strip() or ports.host.user_email(cwd)
        if display_name:
            body["display_name"] = display_name
        if resolved_email:
            body["email"] = resolved_email

    sent_auth = False
    if (
        cfg.url
        and cfg.key
        and (device or not access.bootstrap(cfg.subject))
        and normalize_url(cfg.url) == target_url
    ):
        sent_auth = True

    if access.requires_member and not sent_auth:
        if invite and access.can_sign_in:
            return run_begin_login(ports, target_url, invite, cfg, e)
        return {
            "ok": False,
            "message": "EverOS: connect to the invited identity first, or open the project invitation in your browser.",
        }
    entry = preview.get("entry") or {
        "server": target_url,
        "context": ports.local.digest(code),
        **access.receipt_fields(),
    }
    proof = None
    constraints = entry if preview and access.progress_supported(preview) else None
    if constraints is not None and not sent_auth:
        proof = secrets.token_hex(32)
        body["proof_hash"] = ports.local.digest(proof)
    recover = False
    try:
        with transaction.commit(reviewed=bool(preview)):
            if not device:
                prior = held_request(ports, cfg, target_url, code)
                if prior:
                    return prior
            if proof:
                ports.local.applications.keep(
                    cfg, {**entry, "proof": proof, "last_status": "unverified"}
                )
            reply = ports.service.exchange(
                target_url,
                access,
                cfg.key if sent_auth else None,
                body,
                timeout,
                constraints=constraints,
            )
            if proof and reply.reason == "received":
                # The foreground verifier owns the proof until delivery or timeout.
                ports.local.applications.keep(
                    cfg,
                    {**entry, "proof": proof, "last_status": "unverified"},
                    checking=True,
                )
            elif proof and reply.definitive:
                ports.local.applications.keep(cfg, entry, remove=True)
        if sent_auth and reply.reason in ("unauthorized", "check_identity"):
            # A rejected one-time grant is not proof that the saved identity
            # expired. Recheck it outside the exchange lock before recovery.
            if (
                device
                and ports.service.credential_status(cfg, target_url, timeout)
                != "rejected"
            ):
                return {
                    "ok": False,
                    "message": "The service could not confirm that your original credential expired. Nothing was replaced.",
                }
            if preview:
                return {"ok": False, "message": ports.host.hints["rejected"]}
            if access.requires_member and invite and access.can_sign_in:
                return run_begin_login(ports, target_url, invite, cfg, e)
            recover = device
            if not device and (not force or access.requires_member):
                return {"ok": False, "message": ports.host.hints["rejected"]}
            sent_auth = False
            # Recovery only follows a confirmed rejection, never a timeout or mismatch.
            with transaction.commit(reviewed=bool(preview)):
                reply = ports.service.exchange(
                    target_url, access, None, body, timeout, constraints=constraints
                )
    except EverosError:
        return {
            "ok": False,
            "message": "Could not verify the request. Check progress without resubmitting.",
        }

    if reply.reason != "received":
        return run_rejected_invitation(
            ports,
            cfg,
            target_url=target_url,
            invite=invite,
            e=e,
            preview=preview,
            reply=reply,
        )
    data = reply.data
    if not isinstance(data, dict):
        return {
            "ok": False,
            "message": "Could not verify the request. Check progress without resubmitting.",
        }

    return run_deliver_credential(
        ports,
        cfg,
        transaction=transaction,
        data=data,
        entry=entry,
        target_url=target_url,
        code=code,
        proof=proof,
        access=access,
        preview=preview,
        sent_auth=sent_auth,
        saved_device=saved_device,
        saved_profile=saved_profile,
        recover=recover,
        timeout=timeout,
        e=e,
        zh=zh,
    )
