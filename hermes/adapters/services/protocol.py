"""Classify input and choose the protocol for the selected endpoint before any network call."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import urllib.parse
from typing import Any, NamedTuple

from ...core.connection.addresses import normalize_url
from ...ports.onboarding import BrowserLogin, InvitationError
from . import registry
from .endpoints import EXPLICIT_LOGIN, cloud_link, invitation, valid_gateway

_INVITE_PREFIX = "evr-inv-"
INVITE_EXAMPLE = _INVITE_PREFIX + "..."
SIGN_IN_HELP = "Use connect for no target, sign-in for explicit sign-in, "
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


class Access:
    """The selected service defines the protocol. Callers supply only user intent."""

    def __init__(self, target, gateway, kind):
        self.service = registry.service_for(target, gateway)
        self._can_sign_in = bool(
            target
            and (target == gateway or self.service.login_web)
            and self.service.browser_login
        )
        self.device = kind == "device"

    def bootstrap(self, subject: object) -> bool:
        return self.service.bootstrap(subject)

    @property
    def browser_login(self):
        """Legacy accessor. Transaction rules use the chosen exchange instead."""
        return self.service.browser_login

    @property
    def project_claim(self):
        return self.service.exchange.project_only and not self.device

    @property
    def requires_member(self):
        return self.service.exchange.requires_member and not self.device

    @property
    def accepts_form(self):
        return self.service.exchange.legacy_form and not self.device

    @property
    def preview_route(self):
        return self.service.exchange.preview

    @property
    def route(self):
        routes = self.service.exchange
        return routes.devices if self.device else routes.invitations

    def requires_proof(self, data):
        return (
            self.service.require_space
            or self.requires_member
            or self.device
            or data.get("kind") == "device"
            or bool(data.get("space_id"))
        )

    def valid_reply(self, sent_auth, reused):
        return (
            sent_auth
            if reused
            else not (self.service.exchange.requires_reuse and sent_auth)
        )

    def proof_options(self, data):
        """Keep the public verification kwargs used by pre-registry callers."""
        return {
            "device": self.device
            or (
                not self.service.exchange.project_only and data.get("kind") == "device"
            ),
            "cloud": self.service.require_space or bool(data.get("space_id")),
        }

    @property
    def can_sign_in(self):
        return self._can_sign_in

    def receipt_fields(self):
        return self.service.exchange.receipt_fields()

    def progress_supported(self, preview):
        return self.service.exchange.supports_progress or bool(
            preview.get("supports_status")
        )

    def expected_fields(self, entry):
        fields = ("project_id", "project_name")
        if self.service.require_space:
            fields += ("space_id", "space_name")
        return {"expected_" + attr: entry[attr] for attr in fields if entry.get(attr)}

    def grant_state(self, state):
        if state == "pending_approval" or (
            state == "confirming" and self.service.exchange.accepts_confirming
        ):
            return "pending_approval"
        if (
            state is None
            and not self.device
            and self.service.exchange.allow_missing_status
        ):
            return "joined"
        return state


class Redemption(NamedTuple):
    """Legacy adapter result. Only service implementations use the decoded envelope."""

    target: str
    code: str
    access: Access
    invitation: str | None
    source: dict[str, Any]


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


def connection_input(
    raw_code: str, current: str | None, endpoints: tuple[str | None, str | None]
) -> str | None:
    """A plain service address may select a known entry but cannot redeem credentials."""
    text = raw_code.strip()
    if (
        re.fullmatch(
            r"(?:https?://[^\s?#@]+|(?:localhost|[a-z0-9.-]+):[0-9]+(?:/[^\s?#@]*)?)",
            text,
            re.I,
        )
        and "/join/" not in text
        and not extract_invite_code(text)
    ):
        target = normalize_url(text)
        if target == current:
            return "connect"
        if target in endpoints and target:
            return "sign-in"
        return None
    return raw_code


def is_team_invitation(code: str) -> bool:
    """Check a previously parsed code for the team invitation format."""
    return len(code) == 26


def is_connection_request(code: str) -> bool:
    return bool(re.fullmatch(r"[a-f0-9]{32}", code))


def is_project_invitation(code: str) -> bool:
    return code.startswith(_INVITE_PREFIX)


def request_context(code: str) -> str:
    """Keep the original context hash across versions, including pending approvals."""
    return hashlib.sha256(
        ("cloud" if code in EXPLICIT_LOGIN else code).encode()
    ).hexdigest()


def is_explicit_sign_in(text: str) -> bool:
    return text.strip() in EXPLICIT_LOGIN


def resolve_access(
    raw, endpoints, *, current, explicit, pinned, normalize_url, configured=None
) -> BrowserLogin | Redemption:
    """Resolve intent against local trust settings, without sending credentials."""
    problem = input_problem(raw)
    if problem:
        raise InvitationError(problem)
    gateway, web = endpoints
    try:
        link = cloud_link(raw, endpoints)
        if link:
            if link[:2] != endpoints or (
                explicit and normalize_url(explicit) != gateway
            ):
                raise ValueError("Unexpected target")
            if (pinned or "").strip() and normalize_url(pinned) != gateway:
                raise ValueError("Pinned service mismatch")
            return BrowserLogin(link[0], link[2], False)
        invited = invitation(raw, gateway, web, normalize_url(current))
    except ValueError:
        raise InvitationError(
            "EverOS: use the original invitation from the configured EverOS service."
        ) from None
    address = normalize_url(explicit)
    if invited and (
        (explicit and address != gateway)
        or (
            (pinned or "").strip()
            and normalize_url(pinned) != gateway
            and invited != "cloud"
        )
    ):
        raise InvitationError("EverOS: service addresses do not match.")
    if invited == "cloud":
        if is_explicit_sign_in(raw):
            return BrowserLogin(gateway, "sign-in", True)
        # Generic sign-in must check the saved identity first, even when the
        # currently selected service does not support a browser login.
        return BrowserLogin(current or gateway, "sign-in", True)
    if invited and is_team_invitation(invited):
        return BrowserLogin(gateway, invited, False)

    code = invited or extract_invite_code(raw)
    if not code:
        raise InvitationError(
            "EverOS: no invite code (evr-inv-...) found. Paste the invite code or the full invitation message."
        )
    source = decode_invite_payload(code) or {}
    embedded = normalize_url(source.get("u"))
    for link in re.findall(
        r"""https?://[^\s<>"']+#invite=evr-inv-[a-z2-7]+""", raw, re.I
    ):
        parsed = urllib.parse.urlsplit(link)
        if (
            not embedded
            or parsed.username is not None
            or parsed.query
            or normalize_url(link) != embedded
            or parsed.fragment[7:].lower() != code
        ):
            raise InvitationError(
                "EverOS: the invitation and service addresses do not match."
            )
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
    trusted = configured[0] if configured is not None else gateway
    if not valid_gateway(trusted, target):
        raise InvitationError("EverOS: check your EverOS address before connecting.")
    try:
        access = Access(target, trusted, source.get("k"))
    except ValueError:
        raise InvitationError(
            "EverOS: check the selected service configuration."
        ) from None
    if access.project_claim and source.get("k") == "project":
        invited = code
    return Redemption(target, code, access, invited, source)


def decode_invite_engine(code: str) -> str | None:
    payload = decode_invite_payload(code)
    if not payload or not isinstance(payload.get("u"), str):
        return None
    return normalize_url(payload["u"])
