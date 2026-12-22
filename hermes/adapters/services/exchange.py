"""Interpret one exchange response. Never retry here or let an error select a new endpoint."""

from __future__ import annotations

from ...ports.onboarding import Reply as Reply
from ...ports.service import Record
from .invitations import submit_invitation
from .privacy import includes_credential
from .protocol import Access


def exchange(
    target: str, access: Access, key: str | None, body: Record, timeout: float
) -> Reply:
    if access.requires_member and not key:
        return Reply("identity_required")
    headers = {"authorization": f"Bearer {key}"} if key else {}
    status, payload = submit_invitation(target, access, headers, body, timeout)
    if 200 <= status < 300:
        data = (
            payload.get("data")
            if isinstance(payload, dict) and payload.get("error") is None
            else None
        )
        return Reply("received", data if isinstance(data, dict) else None)
    error = payload.get("error") if isinstance(payload, dict) else None
    error = error if isinstance(error, dict) else {}
    code, message = error.get("code"), error.get("message")
    reason = "refused"
    if key and status == 401:
        reason = "unauthorized"
    elif (
        key
        and access.device
        and status == 403
        and message == "this connect code belongs to another person"
    ):
        reason = "other_identity"
    elif code == "key_limit":
        reason = "key_limit"
    elif (
        key
        and access.device
        and access.service.exchange.verify_device_mismatch
        and code == "target_mismatch"
    ):
        reason = "check_identity"
    elif (
        key
        and access.device
        and access.service.exchange.verify_device_mismatch
        and code == "code_invalid"
    ):
        reason = "invalid_device_code"
    elif key and status == 403 and code == "pending_approval":
        reason = "pending_approval"
    elif key and access.can_sign_in and code == "target_mismatch":
        reason = "login"
    elif access.service.exchange.legacy_form and status == 403:
        if not key:
            reason = "unavailable"
        elif str(message).startswith("invalid, used, revoked or expired"):
            reason = "check_existing"

    if (
        not isinstance(message, str)
        or not message
        or includes_credential(message)
        or body["code"] in message
        or (key and key in message)
    ):
        message = f"HTTP {status}"
    return Reply(
        reason, message=message, definitive=400 <= status < 500 and status != 408
    )
