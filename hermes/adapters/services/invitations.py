"""One-shot invitation endpoints. A failed read never falls through to a submission."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlsplit

from ...core.connection.identity import valid_subject_id
from ...core.onboarding.applications import fields, matches, progress_status
from ...infra.http import _http_json
from ...ports.client import SHORT_TIMEOUT_S, EverosError
from ...ports.service import Record
from . import registry
from .endpoints import _cloud_settings
from .protocol import Access
from .registry import DIRECT, GATEWAY, Service


def preview_invitation(
    target: str, access: Access, key: str | None, code: str, timeout: float
) -> tuple[int, Any]:
    return _http_json(
        "POST",
        target + "/api/v3/" + access.preview_route,
        headers={"authorization": f"Bearer {key}"} if key else {},
        body={"code": code},
        timeout=timeout,
        identity_headers={},
    )


def submit_invitation(
    target: str, access: Access, headers: dict[str, str], body: Record, timeout: float
) -> tuple[int, Any]:
    return _http_json(
        "POST",
        f"{target}/api/v3/{access.route}",
        headers=headers,
        body=body,
        timeout=timeout,
    )


def supports_remote_review(target: str) -> bool:
    parsed = urlsplit(target)
    return parsed.scheme == "https" or parsed.hostname in (
        "127.0.0.1",
        "localhost",
        "::1",
    )


def review_problem(error: EverosError) -> str:
    if not error.status or error.status == 408 or error.status >= 500:
        return "temporary"
    return {403: "unavailable", 409: "conflict", 410: "expired", 429: "busy"}.get(
        error.status, "failed"
    )


def review_invitation(target: str, action: str, **fields: str) -> Record:
    status, response = _http_json(
        "POST",
        f"{target}/plugins/join/{action}",
        body=fields,
        identity_headers={},
        timeout=8,
    )
    if action == "start" and status in (404, 405):
        return {"status": "legacy"}
    if status != 200:
        raise EverosError("Review unavailable", status=status)
    if not isinstance(response, dict) or not isinstance(response.get("data"), dict):
        raise EverosError("Invalid review response")
    return response["data"]


def application_status(target: str, row: Record, key: str | None, paired: bool) -> str:
    """Compatibility for the two original status routes."""
    return check_progress(GATEWAY if paired else DIRECT, target, row, key)


def resume_service(target: str, row: Record, env: dict[str, str]) -> Service | None:
    service = registry.service_for(target, _cloud_settings(env)[0])
    if not service.exchange.accepts_receipt(row):
        return None
    if service.require_space and not valid_subject_id(row.get("space_id")):
        return None
    return service


def check_progress(service: Service, target: str, row: Record, key: str | None) -> str:
    """Update only verified fields from the original receipt."""
    body = (
        {"proof": row["proof"]}
        if row.get("proof")
        else {"request_id": row["request_id"]}
    )
    headers = {} if row.get("proof") else {"authorization": f"Bearer {key}"}
    status, reply = _http_json(
        "POST",
        f"{target}/api/v3/{service.exchange.status}",
        body=body,
        headers=headers,
        timeout=SHORT_TIMEOUT_S,
        identity_headers={},
    )
    if not isinstance(reply, dict):
        return "unverified"
    error_obj = reply.get("error")
    error = error_obj.get("code") if isinstance(error_obj, dict) else None
    if error in ("invite_denied", "denied"):
        return "rejected"
    if status == 401 or error in ("invite_revoked", "authorization_expired"):
        return "revoked"
    if status == 403 and error == "pending_approval":
        return "pending_approval"
    data = reply.get("data")
    if status != 200 or not isinstance(data, dict) or not matches(row, data):
        return "unverified"
    row.update(fields(data))

    return progress_status(data.get("status"))


def _pair_post(
    gateway: str, key: str | None, body: dict[str, str], *, service: Service = GATEWAY
) -> tuple[int, dict[str, Any]]:
    headers = {"authorization": f"Bearer {key}"} if key else {}
    status, result = _http_json(
        "POST",
        gateway + service.claims_path,
        headers=headers,
        body=body,
        timeout=15,
    )
    return status, result if isinstance(result, dict) else {}
