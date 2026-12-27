"""Resolve local trust settings and recognize sign-in links only for the selected service."""

from __future__ import annotations

import base64
import hashlib
import re
import urllib.parse
from typing import Any

from ...core.connection.addresses import _origin, normalize_url
from ...infra.config import _read_json_dict, default_plugin_config_path

_PRODUCTION_GATEWAY = "https://evermemos-gateway-v2.aws.evermind.ai"
_PRODUCTION_WEB = "https://everos.evermind.ai/everos2"


PINS = {
    "dev": "98af6e74a46db8cd64273949f13d3f1dce9df76d9c80c041da635061873bd695",
    "test": "59c3ea40a4164f1830328cff341d1eb9e4e34625221e87f07e0e20c030aaf0e4",
}
_CONNECTION_ID = re.compile(r"[a-f0-9]{32}")
_LINK = re.compile(
    r"https://everos\.evermind\.ai/connect#v1\.(dev|test|prod|local)"
    r"(?:\.([a-zA-Z0-9_-]{1,1024}))?\.(connect|invite)\.([a-zA-Z0-9_-]{1,8192})"
)


def trusted_pair(server: str, web: str, stage: str | None = None) -> bool:
    if not all(
        isinstance(value, str) and value.startswith("https://")
        for value in (server, web)
    ):
        return False
    digest = hashlib.sha256((server + "\n" + web).encode()).hexdigest()
    return digest == PINS.get(stage) if stage else digest in PINS.values()


def cloud_link(
    raw: str, default: tuple[str | None, str | None]
) -> tuple[str, str, str] | None:
    """Malformed links cannot fall through to raw-code redemption."""
    if not re.search(r"/connect#|#v1\.", raw, re.I):
        return None
    match = _LINK.fullmatch(raw.strip())
    if not match:
        raise ValueError("Malformed connection link")
    stage, encoded, action, code = match.groups()
    if action == "connect":
        valid = _CONNECTION_ID.fullmatch(code)
    else:
        valid = re.fullmatch(r"[A-Z2-7]{26}|evr-inv-[a-z2-7]{16,}", code)
    if not valid or bool(encoded) != (stage in PINS):
        raise ValueError("Unexpected connection target")
    if encoded:
        pair = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        if base64.urlsafe_b64encode(pair).decode().rstrip("=") != encoded:
            raise ValueError("Noncanonical address")
        server, web = pair.decode("ascii").split("\n")
        if not trusted_pair(server, web, stage):
            raise ValueError("Unknown address")
        return server, web, code
    if stage == "prod":
        return _PRODUCTION_GATEWAY, _PRODUCTION_WEB, code
    server, web = default
    if (
        not server
        or not web
        or _origin(server) != _origin(web)
        or urllib.parse.urlsplit(server).hostname
        not in ("127.0.0.1", "localhost", "::1")
    ):
        raise ValueError("No matching local configuration")
    return server, web, code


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


# The former explicit login command remains a valid input and wire value.
EXPLICIT_LOGIN = frozenset({"sign-in", "cloud"})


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
    if not current_url:
        return False, (
            "Offer “Sign in or register for EverOS” or “Use an invitation or service address”. "
            "Use code sign-in only after the user selects sign-in."
        )
    return True, "Use everos_join with code connect for the selected service."


def invitation(raw, gateway, web, current_url) -> str | None:
    """Recognize trusted Cloud URLs without changing legacy code redemption."""
    if raw.strip() in EXPLICIT_LOGIN or raw.strip() == "connect":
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


def valid_gateway(gateway, target):
    # Incomplete optional sign-in settings never change an unrelated service's
    # protocol. The production gateway is never a fallback direct deployment.
    return target != _PRODUCTION_GATEWAY or gateway == target


def invitation_page(
    web: str, code: str, expected: dict[str, str], pair: str = ""
) -> str:
    """Expected labels can veto a mismatch, never select a different server."""
    params = {"pair": pair} if pair else {}
    params.update(expected)
    if _CONNECTION_ID.fullmatch(code):
        params["connection_request_id"] = code
        code = "assistant"
    base = urllib.parse.urljoin(
        web, "/join/" + ("assistant" if code in EXPLICIT_LOGIN else code)
    )
    return base + ("#" + urllib.parse.urlencode(params) if params else "")


def matches_target(
    target: str,
    paired: bool,
    expected: dict[str, str],
    data: dict[str, Any],
    normalize_url,
) -> bool:
    if expected.get("project") and expected["project"] != data.get("project_name"):
        return False
    hint = expected.get("target")
    if not hint:
        return True
    if paired:
        return hint == data.get("space_name")
    if re.search(r"[?#@\s]", hint):
        return False
    if "://" not in hint:
        hint = urllib.parse.urlsplit(target).scheme + "://" + hint
    return normalize_url(hint) == target


def _cloud_settings(env):
    return settings(
        env, _read_json_dict(default_plugin_config_path(env)), normalize_url
    )


configured_endpoints = _cloud_settings


def _cloud_invite(raw, env, current_url=None):
    return invitation(raw, *_cloud_settings(env), normalize_url(current_url))
