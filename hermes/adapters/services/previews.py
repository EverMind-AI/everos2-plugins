"""Perform read-only invitation checks and normalize the result before any submission."""

from __future__ import annotations

from ...core.connection.addresses import normalize_url
from ...core.connection.identity import valid_subject_id
from ...ports.client import ClientConfig
from ...ports.onboarding import Preview as Preview
from ...ports.service import Record
from .endpoints import matches_target
from .identity import credential_status
from .invitations import preview_invitation
from .privacy import _safe_label
from .protocol import Redemption


def _valid_details(data: Record, request: Redemption, identity: Record) -> bool:
    service = request.access.service
    if not isinstance(data.get("require_approval"), bool) or any(
        field in data and not isinstance(data[field], bool)
        for field in ("requires_sign_in", "needs_name")
    ):
        return False
    project, name = data.get("project_id"), data.get("project_name")
    if (project is not None or name is not None or service.exchange.project_only) and (
        not _safe_label(project) or not _safe_label(name)
    ):
        return False
    if service.require_space and (
        not _safe_label(data.get("space_id"))
        or data["space_id"] != identity.get("space_id")
    ):
        return False
    subject = data.get("subject_id")
    return subject is None or (
        valid_subject_id(subject)
        and subject == (identity.get("subject") or {}).get("id")
    )


def inspect_invitation(
    request: Redemption,
    cfg: ClientConfig,
    expected: dict[str, str],
    *,
    inspect: bool,
    timeout: float,
) -> Preview:
    """An address hint can reject a request. It cannot select where a key goes."""
    target, code, access, invite, _ = request
    service = access.service
    if not service.require_space and not matches_target(
        target, False, {"target": expected.get("target", "")}, {}, normalize_url
    ):
        return Preview("mismatch")
    if access.project_claim and not invite:
        return Preview("denied")
    identity: Record = {}
    key = cfg.key if cfg.url == target else None
    if key:
        auth = credential_status(cfg, target, timeout, verified=identity)
        if auth != "verified":
            return Preview(auth)
        if not inspect and access.bootstrap(identity["subject"]["id"]):
            return Preview("choose_identity")
    elif access.requires_member:
        return Preview("login" if access.can_sign_in else "identity_required")

    status, payload = preview_invitation(target, access, key, code, timeout)
    return describe_preview(
        request, status, payload, expected, identity, inspect=inspect
    )


def describe_preview(
    request: Redemption,
    status: int,
    payload: object,
    expected: dict[str, str],
    identity: Record,
    *,
    inspect: bool,
) -> Preview:
    """Return facts for the onboarding decision, without making a new request."""
    access = request.access
    service = access.service
    legacy = status in (404, 405)
    error = payload.get("error") if isinstance(payload, dict) else None
    reason = error.get("code") if isinstance(error, dict) else None
    if not reason and isinstance(payload, dict):
        reason = payload.get("code")
    wrong_target = reason == "target_mismatch"
    if access.requires_member and (legacy or wrong_target):
        return Preview("login" if access.can_sign_in else "identity_required")
    if legacy:
        if (
            inspect
            or expected.get("project")
            or not access.accepts_form
            or service.require_space
        ):
            return Preview("denied")
        return Preview("legacy", identity)

    data = payload.get("data") if isinstance(payload, dict) else None
    if (
        status != 200
        or not isinstance(data, dict)
        or not _valid_details(data, request, identity)
    ):
        return Preview("denied")
    if not matches_target(
        request.target, service.require_space, expected, data, normalize_url
    ):
        return Preview("mismatch")
    return Preview("verified", identity, data)
