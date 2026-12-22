"""Authenticate identity, service and project independently of credential issuance."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlsplit

from ...core.connection.addresses import normalize_url
from ...core.connection.identity import valid_subject_id
from ...core.project.access import project_access
from ...infra.http import _http_json
from ...ports.client import ClientConfig, EverosError
from ...ports.service import IdentityRequest, Record
from .protocol import Access
from .registry import Service


def target_label(address: str | None, identity: Record) -> str | None:
    """Profiles already display the address. Only prompts need the fallback."""
    if scope := identity.get("space_id"):
        return scope
    if not address:
        return None
    location = urlsplit(address)
    return location.netloc + location.path.rstrip("/")


def status_fields(identity: Record) -> Record:
    """Keep the status response compatible without exposing wire policy to the host."""
    return {"space_id": identity["space_id"]} if identity.get("space_id") else {}


def matches_grant(
    data: dict[str, Any],
    *,
    project: bool | None,
    existing_key: bool,
    rejected: bool,
    pinned: bool,
) -> bool:
    """Compatibility entry for the original scoped browser protocol."""
    return valid_grant(
        data,
        project=project,
        existing_key=existing_key,
        rejected=rejected,
        pinned=pinned,
        require_space=True,
    )


def valid_grant(
    data: dict[str, Any],
    *,
    project: bool | None,
    existing_key: bool,
    rejected: bool,
    pinned: bool,
    require_space: bool,
) -> bool:
    """A successful browser sign-in alone does not prove a project was joined."""
    reuse = data.get("key_reused", False)
    switched = data.get("switched", False)
    if (
        data.get("status") != "joined"
        or data.get("kind") != "device"
        or type(reuse) is not bool
        or type(switched) is not bool
        or not valid_subject_id(data.get("subject_id"))
        or (data.get("space_id") is not None and not valid_subject_id(data["space_id"]))
        or (require_space and not valid_subject_id(data.get("space_id")))
    ):
        return False
    project_id = data.get("project_id")
    if project_id is not None and not valid_subject_id(project_id):
        return False
    if project is not None and project is not bool(project_id):
        return False
    if reuse:
        return existing_key and not switched and not rejected and not data.get("key")
    if switched and (not existing_key or pinned or rejected):
        return False
    if existing_key and not (switched or rejected):
        return False
    return isinstance(data.get("key"), str) and bool(data["key"].strip())


def verify_connection(
    request: IdentityRequest,
    target: str,
    data: dict[str, Any],
    key: str | None,
    *,
    device: bool,
    cloud: bool,
    timeout: float,
    verified: dict[str, Any] | None = None,
    project_claim: bool = False,
) -> bool:
    """Compatibility entry for clients using the previous paired proof rules."""
    return _check_identity(
        request,
        target,
        data,
        key,
        device=device,
        require_space=cloud,
        require_reused_project=cloud and not device,
        timeout=timeout,
        verified=verified,
        project_claim=project_claim,
        allow_project=cloud and project_claim,
    )


def verify_grant(
    service: Service,
    target: str,
    data: Record,
    key: str | None,
    *,
    device: bool,
    timeout: float,
    verified: Record,
    project_claim: bool = False,
) -> bool:
    """A browser is just one way to receive a grant. Verify its scope separately."""
    try:
        return _check_identity(
            _http_json,
            target,
            data,
            key,
            device=device,
            require_space=service.require_space or bool(data.get("space_id")),
            require_reused_project=not device
            and service.exchange.requires_reuse
            and service.exchange.project_only,
            timeout=timeout,
            verified=verified,
            project_claim=project_claim,
            allow_project=project_claim,
        )
    except EverosError:
        return False


def verify_exchange(
    access: Access,
    target: str,
    data: Record,
    key: str | None,
    *,
    timeout: float,
    verified: Record,
) -> bool:
    return verify_grant(
        access.service,
        target,
        data,
        key,
        device=access.device
        or (not access.project_claim and data.get("kind") == "device"),
        timeout=timeout,
        verified=verified,
        project_claim=access.project_claim,
    )


def _check_identity(
    request: IdentityRequest,
    target: str,
    data: dict[str, Any],
    key: str | None,
    *,
    device: bool,
    require_space: bool,
    require_reused_project: bool,
    allow_project: bool,
    timeout: float,
    verified: dict[str, Any] | None = None,
    project_claim: bool = False,
) -> bool:
    if (
        not isinstance(key, str)
        or not key.strip()
        or not isinstance(data, dict)
        or type(data.get("key_reused", False)) is not bool
        or (data.get("key_reused") and data.get("key"))
        or not valid_subject_id(data.get("subject_id"))
        or (require_space and not valid_subject_id(data.get("space_id")))
    ):
        return False
    if device and (
        data.get("kind") != "device"
        or data.get("status") != "joined"
        or (data.get("project_id") and not allow_project)
    ):
        return False
    if require_reused_project and (
        not data.get("project_id")
        or not data.get("key_reused")
        or data.get("key")
        or data.get("kind") == "device"
    ):
        return False
    response_headers: dict[str, str] = {}
    try:
        status, result = request(
            "GET",
            f"{target}/api/v3/me",
            headers={"authorization": f"Bearer {key}"},
            timeout=timeout,
            identity_headers=response_headers,
        )
    except (OSError, ValueError):
        return False
    identity = result.get("data") if isinstance(result, dict) else None
    subject = identity.get("subject") if isinstance(identity, dict) else None
    valid = (
        status == 200
        and isinstance(subject, dict)
        and valid_subject_id(subject.get("id"))
        and subject["id"] == data["subject_id"]
        and identity.get("management", False) is False
        and (
            not project_claim or bool(project_access(identity, data.get("project_id")))
        )
        and (not require_space or response_headers.get("space") == data["space_id"])
    )
    if valid and verified is not None:
        verified.update(identity, space_id=response_headers.get("space") or None)
    return valid


def _verify_connection(target, data, key, **options):
    try:
        return verify_connection(_http_json, target, data, key, **options)
    except EverosError:
        return False


def fetch_identity(
    target: str, key: str, timeout: float, *, identity_headers: dict[str, str]
) -> tuple[int, Any]:
    """Request the selected identity without following a redirect."""
    return _http_json(
        "GET",
        target + "/api/v3/me",
        headers={"authorization": "Bearer " + key},
        timeout=timeout,
        identity_headers=identity_headers,
    )


def credential_status(
    cfg: ClientConfig,
    target: str,
    timeout: float = 10,
    *,
    verified: dict[str, Any] | None = None,
) -> str:
    if not cfg.key or normalize_url(cfg.url) != target:
        return "missing"
    headers: dict[str, str] = {}
    try:
        status, result = fetch_identity(
            target, cfg.key, timeout, identity_headers=headers
        )
        if status == 401:
            return "rejected"
        if (
            status == 403
            and (result.get("error") or {}).get("code") == "pending_approval"
        ):
            return "pending_approval"
        data = result.get("data") or {}
        if status == 200 and data.get("management", False) is not False:
            return "management"
        subject = (data.get("subject") or {}).get("id")
        if (
            status == 200
            and valid_subject_id(subject)
            and (not cfg.subject or cfg.subject == subject)
            and (not cfg.space_id or cfg.space_id == headers.get("space"))
        ):
            if verified is not None:
                verified.update(data, space_id=headers.get("space") or None)
            return "verified"
    except (EverosError, AttributeError, ValueError, OSError):
        pass
    return "unverified"


def classify_failure(error: Exception) -> str:
    """Return an action-neutral reason for every status surface."""
    if getattr(error, "code", None) == "pending_approval":
        return "pending_approval"
    if getattr(error, "status", None) == 401:
        return "rejected"
    return "unverified"


def workspace_failure(error: Exception) -> Record:
    """Preserve the legacy display field without host-side transport handling."""
    status = getattr(error, "status", None)
    return {"status": status if type(status) is int else None}
