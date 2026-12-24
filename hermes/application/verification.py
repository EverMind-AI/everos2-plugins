"""Verify the current identity before approving a shared credential or reporting a successful join."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import replace
from typing import Any

from ..core.connection.addresses import normalize_url
from ..core.connection.identity import valid_subject_id
from ..core.memory.scope import valid_scope
from ..ports.client import SHORT_TIMEOUT_S, ClientConfig, EverosError
from ..ports.memory import ControlBlockedError
from ..ports.onboarding import (
    Access,
    Onboarding,
)
from ..ports.service import ScopeReader


def run_confirm_shared(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    code: str,
    before_approval: Callable[[ClientConfig], None],
) -> str:
    """Only called from the user command handler, never a model tool."""
    changed = "EverOS: no matching confirmation. Check status and retry."
    digest = cfg.needs_approval
    if not digest or digest[:8] != code.strip().lower():
        return changed
    try:
        entry = ports.local.profiles.profile_pool(cfg.client_config)["profiles"].get(
            cfg.profile
        )
        if (
            not entry
            or ports.local.fingerprint(cfg.profile, entry) != digest
            or normalize_url(entry["url"]) != cfg.url
        ):
            return changed
        candidate = replace(cfg, key=entry["key"], needs_approval=None)
        status = ports.service.credential_status(candidate, cfg.url, SHORT_TIMEOUT_S)
        if status == "rejected":
            return "EverOS: the saved key was rejected. Request a fresh personal connection and choose Connect separately for this assistant. No connection was changed."
        if status == "pending_approval":
            return "EverOS: waiting for admin approval. Repeat this confirmation after approval. Memory stays off."
        if status != "verified":
            return (
                "EverOS: could not verify the identity and service. Memory stays off."
            )
        if ports.local.profiles.inspect_client_config() != cfg:
            return changed
        # Fence queued turns for the verified key before making it visible.
        before_approval(candidate)
        ports.local.profiles.approve_shared(cfg, digest)
        return ports.host.confirmed_profile(cfg.profile)
    except (AttributeError, EverosError, OSError, ValueError):
        return "EverOS: verification failed. Memory stays off. Check the service and retry."


def run_connection_details(
    ports: Onboarding,
    /,
    client: ScopeReader,
    identity: dict[str, Any],
    *,
    zh: bool,
    reused: bool = False,
    joined_project: str | None = None,
    session_project: str | None = None,
    personal: bool = False,
    paused: bool = False,
) -> tuple[dict[str, Any] | None, str]:
    raw_scope = identity.get("assistant_scope")
    if valid_scope(raw_scope):
        scope: dict[str, Any] | None = raw_scope
    else:
        try:
            scope = client.assistant_scope()
        except ControlBlockedError:
            raise
        except (EverosError, OSError, ValueError):
            scope = None
    text = ports.host.connection_summary(
        identity,
        scope,
        lambda name: ports.service.includes_credential(name) or client.key in name,
        zh=zh,
        reused=reused,
        joined_project=joined_project,
        session_project=session_project,
        personal=personal,
        **({"paused": True} if paused else {}),
    )
    return scope, text


def run_after_join(
    ports: Onboarding,
    /,
    target: str,
    key: str,
    verified: dict[str, Any],
    zh: bool,
    data: dict[str, Any] | None = None,
) -> str:
    # A legacy service can accept the request without returning a full identity.
    # Never infer a person's name, project access or enabled capture from a key.
    client = ports.service.client(target, key)
    try:
        identity = verified or client.identity()
        subject = (identity.get("subject") or {}).get("id")
        if (
            not valid_subject_id(subject)
            or identity.get("management")
            or (data and data.get("subject_id") and subject != data["subject_id"])
            or (
                data
                and data.get("space_id")
                and identity.get("space_id") != data["space_id"]
            )
        ):
            raise EverosError("Unverified identity")
    except (EverosError, OSError, ValueError, TypeError, AttributeError):
        return (
            "暂时无法核实身份和记忆设置，请稍后查看连接状态，无需重复提交。"
            if zh
            else "Identity and memory settings could not be verified. Check status later without resubmitting."
        )
    _, message = run_connection_details(
        ports,
        client,
        identity,
        zh=zh,
        reused=data is None or bool(data.get("key_reused")),
        joined_project=data.get("project_id") if data else None,
    )
    return message


def run_check_saved_identity(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    target: str,
    timeout: float,
    *,
    access: Access | None = None,
) -> str | None:
    subject = cfg.subject
    if not valid_subject_id(subject):
        verified: dict[str, Any] = {}
        status = ports.service.credential_status(
            cfg, target, timeout, verified=verified
        )
        if status == "pending_approval":
            return ports.host.hints["pending"]
        if status == "rejected":
            return ports.host.hints["rejected"]
        if status == "management":
            return ports.host.hints["owner"]
        subject = (verified.get("subject") or {}).get("id")
    if not valid_subject_id(subject):
        return "EverOS: unable to verify your current identity. Nothing was redeemed. Check the connection and retry."
    if (
        access.bootstrap(subject)
        if access is not None
        else ports.service.bootstrap(target, subject)
    ):
        return ports.host.hints["choose"]
    return None
