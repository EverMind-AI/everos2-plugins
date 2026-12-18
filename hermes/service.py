"""Deployment adapter. Only local settings may select a browser sign-in service."""

from __future__ import annotations

import base64
import json
import re
import urllib.parse
from typing import Any, NamedTuple

_PRODUCTION_GATEWAY = "https://evermemos-gateway-v2.aws.evermind.ai"
_PRODUCTION_WEB = "https://everos.evermind.ai/everos2"


_INVITE_PREFIX = "evr-inv-"
_CODE_LOWER_RE = re.compile(r"evr-inv-[a-z2-7]+")
_CODE_ANY_RE = re.compile(r"evr-inv-[a-z2-7]+", re.I)
_BARE_SECRET_RE = re.compile(r"^[0-9a-f]{16,128}$", re.I)


def decode_invite_payload(code: str) -> dict[str, Any] | None:
    c = (code or "").strip()
    if not c.lower().startswith(_INVITE_PREFIX):
        return None
    body = c[len(_INVITE_PREFIX) :].upper()
    pad = "=" * ((8 - len(body) % 8) % 8)
    try:
        raw = base64.b32decode(body + pad, casefold=True)
        parsed = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def extract_invite_code(text: str | None) -> str | None:
    raw = (text or "").strip()
    if not raw:
        return None
    for regex in (_CODE_LOWER_RE, _CODE_ANY_RE):
        for match in regex.finditer(raw):
            candidate = match.group(0).lower()
            payload = decode_invite_payload(candidate)
            if payload and payload.get("s"):
                return candidate
    m = _CODE_ANY_RE.search(raw)
    if m:
        return m.group(0).lower()
    if _BARE_SECRET_RE.fullmatch(raw):
        return raw
    return None


def _origin(url: str) -> tuple[str, str, int]:
    p = urllib.parse.urlsplit(url)
    scheme = p.scheme.lower()
    host = (p.hostname or "").lower()
    port = p.port if p.port is not None else (443 if scheme == "https" else 80)
    return (scheme, host, port)


def _cloud_endpoint(value, normalize_url) -> str | None:
    if not isinstance(value, str) or re.search(r"[?#@\s]", value):
        return None
    url = normalize_url(value)
    if url and (
        url.startswith("https://")
        or urllib.parse.urlsplit(url).hostname in ("localhost", "127.0.0.1", "::1")
    ):
        return url
    return None


def settings(env, prefs, normalize_url) -> tuple[str | None, str | None]:
    gateway = _cloud_endpoint(
        normalize_url=normalize_url,
        value=(env.get("EVEROS_CLOUD_URL") or "").strip()
        or prefs.get("cloud_url")
        or _PRODUCTION_GATEWAY,
    )
    web = _cloud_endpoint(
        normalize_url=normalize_url,
        value=(env.get("EVEROS_CLOUD_WEB_URL") or "").strip()
        or prefs.get("cloud_web_url")
        or (_PRODUCTION_WEB if gateway == _PRODUCTION_GATEWAY else None),
    )
    return gateway, web


def connection_entry(
    current_url: str | None, gateway: str | None, web: str | None
) -> tuple[bool, str]:
    if current_url and current_url != gateway:
        return False, (
            "Use an invitation or one-time personal connection code from the selected "
            "EverOS service. Do not start sign-in at another service."
        )
    if not gateway or not web:
        return False, (
            "Sign-in is unavailable for the configured service. "
            "Check its address or use a personal connection code."
        )
    return True, (
        "Without an invitation, call everos_join with code connect to start sign-in. "
        "Show the user only the private link returned by the tool and the matching code."
    )


def invitation(raw, gateway, web, current_url) -> str | None:
    """Recognize trusted Cloud URLs without changing legacy code redemption."""
    if raw.strip() in {"cloud", "connect"}:
        return "cloud"
    if re.fullmatch(r"[a-z2-7]{26}", raw.strip(), re.I):
        if (
            re.fullmatch(r"[a-f2-7]+", raw.strip(), re.I)
            and current_url
            and current_url != gateway
        ):
            return None
        if not gateway or not web:
            raise ValueError("Incomplete Cloud configuration")
        return raw.strip().upper()
    urls = re.findall(r"""https?://[^\s<>"']+/join/[^\s<>"']+""", raw, re.I)
    if not urls:
        return None
    parsed = urllib.parse.urlsplit(re.sub(r"[),。，]+$", "", urls[0]))
    match = re.fullmatch(r"/join/([a-z2-7]{26}|evr-inv-[a-z2-7]+)", parsed.path, re.I)
    if (
        len(urls) != 1
        or not web
        or not match
        or parsed.fragment
        or parsed.query
        or parsed.username is not None
        or _origin(parsed.geturl()) != _origin(web)
    ):
        raise ValueError("Untrusted invitation")
    code = match[1]
    return code.upper() if len(code) == 26 else code.lower()


def verify_connection(
    request,
    target: str,
    data: dict[str, Any],
    key: str | None,
    *,
    device: bool,
    cloud: bool,
    timeout: float,
    verified: dict[str, Any] | None = None,
) -> bool:
    if not key or not data.get("subject_id") or (cloud and not data.get("space_id")):
        return False
    if device and (
        data.get("kind") != "device"
        or data.get("status") != "joined"
        or data.get("project_id")
    ):
        return False
    if (
        cloud
        and not device
        and (
            not data.get("project_id")
            or not data.get("key_reused")
            or data.get("key")
            or data.get("kind") == "device"
        )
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
        and subject.get("id") == data["subject_id"]
        and (not cloud or response_headers.get("space") == data["space_id"])
    )
    if valid and verified is not None:
        verified.update(identity, space_id=response_headers.get("space"))
    return valid


class Access:
    """The selected service defines the protocol. Callers supply only user intent."""

    def __init__(self, target, gateway, kind):
        self.browser_login = target == gateway
        self.device = kind == "device"
        self.project_claim = self.browser_login and not self.device
        self.accepts_form = not self.browser_login and not self.device
        self.route = (
            ("connect/redeem" if self.device else "invites/redeem")
            if self.browser_login
            else "collab/invites/redeem"
        )

    def requires_proof(self, data):
        return (
            self.browser_login
            or self.device
            or data.get("kind") == "device"
            or bool(data.get("space_id"))
        )

    def valid_reply(self, sent_auth, reused):
        return sent_auth if reused else not (self.browser_login and sent_auth)

    def proof_options(self, data):
        return {
            "device": self.device
            or (not self.browser_login and data.get("kind") == "device"),
            "cloud": self.browser_login or bool(data.get("space_id")),
        }


def valid_gateway(gateway, target):
    return gateway and (target != _PRODUCTION_GATEWAY or gateway == target)


def input_problem(raw):
    if re.search(r"evk_[a-z0-9_-]{8,}|evr-key-[a-z0-9_-]{24,}", raw, re.I):
        return "Never send a permanent key. Revoke the exposed key and get a one-time personal connection code from your EverOS service."
    codes = re.findall(
        r"(?i:evr-inv-[a-z2-7]+)|(?<![a-zA-Z0-9_-])(?:[A-Z2-7]{26}|(?=[a-z]{0,25}[2-7])[a-z2-7]{26})(?![a-zA-Z0-9_-])",
        raw,
    )
    if len({code.lower() for code in codes}) > 1:
        return "More than one code found. Paste only the latest invitation or personal connection code."
    return None


class InvitationError(ValueError):
    """A displayable error that never includes the input or the credential."""


class BrowserLogin(NamedTuple):
    target: str | None
    code: str
    sign_in: bool


class Redemption(NamedTuple):
    target: str
    code: str
    access: Access
    invitation: str | None
    source: dict[str, Any]


def resolve_access(
    raw, endpoints, *, current, explicit, pinned, normalize_url
) -> BrowserLogin | Redemption:
    """Resolve intent against local trust settings, without sending credentials."""
    problem = input_problem(raw)
    if problem:
        raise InvitationError(problem)
    gateway, web = endpoints
    try:
        invited = invitation(raw, gateway, web, normalize_url(current))
    except ValueError:
        raise InvitationError(
            "EverOS: use the original invitation from the configured EverOS service."
        ) from None
    address = normalize_url(explicit)
    if invited and explicit and address != gateway:
        raise InvitationError("EverOS: service addresses do not match.")
    if invited == "cloud":
        # Generic sign-in must check the saved identity first, even when the
        # currently selected service does not support a browser login.
        return BrowserLogin(current or gateway, invited, True)
    if invited and len(invited) == 26:
        return BrowserLogin(gateway, invited, False)

    code = invited or extract_invite_code(raw)
    if not code:
        raise InvitationError(
            "EverOS: no invite code (evr-inv-...) found. Paste the invite code or the full invitation message."
        )
    source = decode_invite_payload(code) or {}
    embedded = normalize_url(source.get("u"))
    if invited and (
        source.get("k") != "project" or not embedded or embedded != gateway
    ):
        raise InvitationError(
            "EverOS: project invitation does not match the configured EverOS service."
        )
    target = address or embedded or current
    if (
        (explicit and not address)
        or (source.get("u") and not embedded)
        or (embedded and address and embedded != address)
        or ((pinned or "").strip() and normalize_url(pinned) != target)
    ):
        raise InvitationError(
            "EverOS: service addresses do not match. Existing credentials were kept."
        )
    if not target:
        raise InvitationError(
            "EverOS: this code has no service address. Ask for the original invitation with its EverOS address."
        )
    if not valid_gateway(gateway, target):
        raise InvitationError("EverOS: check your EverOS address before connecting.")
    access = Access(target, gateway, source.get("k"))
    if access.project_claim and source.get("k") == "project":
        invited = code
    return Redemption(target, code, access, invited, source)
