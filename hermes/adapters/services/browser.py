"""Handle trusted browser claims separately from invitation exchange and identity scope."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict, dataclass

from ...core.connection.addresses import _origin, normalize_url
from ...infra.git import device_name
from ...ports.service import Record
from . import registry
from .endpoints import (
    EXPLICIT_LOGIN,
    _cloud_endpoint,
    cloud_link,
    configured_endpoints,
    trusted_pair,
    connection_entry,
    matches_target,
)
from .identity import valid_grant, verify_grant
from .invitations import _pair_post
from .registry import Service


def login_endpoints(
    env: dict[str, str],
    target: str | None = None,
    saved_web: str | None = None,
) -> tuple[str | None, str | None]:
    """Resolve a stored endpoint anew, never use a URL supplied by a receipt."""
    default, web = configured_endpoints(env)
    if target and saved_web and trusted_pair(target, saved_web):
        registry.validated[target] = saved_web
    server = target or default
    if not server:
        return None, None
    try:
        service = registry.service_for(server, default)
    except ValueError:
        return None, None
    if not service.browser_login:
        return server, None
    local = service.login_web or (web if default == server else None)
    return server, _cloud_endpoint(local, normalize_url)


def review_revision(env: dict[str, str], target: str) -> str:
    """Bind a local confirmation to the trusted service selection, not its URL alone."""
    default, web = configured_endpoints(env)
    selection = registry.service_for(target, default)
    state = json.dumps([target, default, web, asdict(selection)], sort_keys=True)
    return hashlib.sha256(state.encode()).hexdigest()


def connection_hint(url: str | None, env: dict[str, str]) -> str:
    return connection_entry(url, *login_endpoints(env, url))[1]


def request_endpoints(
    env: dict[str, str], raw: str, current: str | None, explicit: str | None = None
) -> tuple[str | None, str | None]:
    """Only local registration can associate a browser origin with a service."""
    default = login_endpoints(env)
    link = cloud_link(raw, default)
    if link:
        server, web, _ = link
        if trusted_pair(server, web):
            registry.validated[server] = web
        if login_endpoints(env, server) != (server, web):
            raise ValueError("Conflicting service configuration")
        return server, web
    text = raw.strip()
    # Review keeps the chosen server and the normalized input separately.
    # Re-resolve that local registration, never select a service from a label.
    if explicit and (
        text in EXPLICIT_LOGIN or re.fullmatch(r"[a-z2-7]{26}", text, re.I)
    ):
        server = normalize_url(explicit)
        if server:
            return login_endpoints(env, server)
    if text == "connect" and current:
        return login_endpoints(env, current)
    if text in EXPLICIT_LOGIN:
        return default
    candidates = []
    address = normalize_url(text) if not re.search(r"[\s#?@]", text) else None
    origins = {
        _origin(url)
        for url in re.findall(r"""https?://[^\s<>"']+/join/[^\s<>"']+""", text, re.I)
    }
    for server in {default[0], *(url for url, _ in registry.REGISTERED)}:
        if not server:
            continue
        base, web = login_endpoints(env, server)
        if (
            base
            and web
            and (
                (address and address in (web, base))
                or (origins and _origin(web) in origins)
            )
        ):
            candidates.append((base, web))
    if len(candidates) > 1:
        raise ValueError("Ambiguous sign-in destination.")
    return candidates[0] if candidates else default


def login_service(server: str, web: str | None, env: dict[str, str]) -> Service | None:
    if not web or not server or (server, web) != login_endpoints(env, server, web):
        return None
    return registry.service_for(server, configured_endpoints(env)[0])


def existing_membership(
    server: str,
    key: str,
    code: str,
    expected: Record,
    *,
    service: Service | None = None,
) -> tuple[str, Record]:
    """This lookup can only prove an existing membership. It cannot issue a key."""
    service = service or registry.service_for(server, server)
    if not service.browser_login:
        return "unavailable", {}
    status, result = _pair_post(server, key, {"team_code": code}, service=service)
    data = result.get("data")
    identity: Record = {}
    if (
        status == 200
        and isinstance(data, dict)
        and data.get("key_reused") is True
        and not data.get("key")
        and not data.get("project_id")
        and matches_target(server, service.require_space, expected, data, normalize_url)
        and verify_grant(
            service, server, data, key, device=True, timeout=15, verified=identity
        )
    ):
        return "joined", identity
    error = result.get("error")
    if isinstance(error, dict) and error.get("code") == "target_mismatch":
        return "login", {}
    return "unavailable", {}


@dataclass(frozen=True)
class Claim:
    status: str
    data: Record | None = None


def claim(
    server: str,
    row: Record,
    key: str | None,
    assistant: str,
    *,
    service: Service = registry.GATEWAY,
) -> Claim:
    body = {
        "verifier": row["verifier"],
        "context_hash": row["context"],
        "assistant": assistant,
        "device_name": device_name(),
    }
    if row.get("request_id"):
        body["request_id"] = row["request_id"]
    status, reply = _pair_post(server, key, body, service=service)
    if status == 429 or status >= 500:
        return Claim("unverified")
    if status >= 400:
        error = reply.get("error")
        code = (error.get("code") if isinstance(error, dict) else None) or reply.get(
            "code"
        )
        if code in ("invite_denied", "denied"):
            return Claim("rejected")
        if code == "invite_revoked":
            return Claim("revoked")
        if (
            code == "authorization_expired"
            and row.get("connection_request")
            and not row.get("request_id")
        ):
            return Claim("confirmation_expired")
        if code == "key_limit":
            return Claim("key_limit")
        return Claim("needs_confirmation")
    data = reply.get("data")
    if not isinstance(data, dict):
        return Claim("unverified")
    return Claim("received", data)


def accepts_claim(
    service: Service, row: Record, data: Record, *, existing_key: bool, pinned: bool
) -> bool:
    if row.get("connection_request"):
        request = data.get("connection_request_id")
        if not isinstance(request, str) or not re.fullmatch(r"[a-f0-9]{32}", request):
            return False
        if hashlib.sha256(request.encode()).hexdigest() != row.get("context"):
            return False
    return valid_grant(
        data,
        project=None if row.get("connection_request") else row.get("project"),
        existing_key=existing_key,
        rejected=bool(row.get("rejected")),
        pinned=pinned,
        require_space=service.require_space,
    )


def review_link(message: str, assistant: str) -> str | None:
    """Recognize only the private assistant-specific handoff emitted by a review worker."""
    for line in message.splitlines():
        if re.fullmatch(
            r"https?://\S+#pair="
            + re.escape(assistant)
            + r"\.[0-9a-f]{64}(?:\.connected)?(?:&(?:target|project|connection_request_id)=[^&\s#]+){0,3}",
            line,
        ):
            return line
    return None
