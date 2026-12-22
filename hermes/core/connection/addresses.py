"""Canonical service addresses and origin checks for redirects."""

from __future__ import annotations

import re
import urllib.parse

_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _format_host(host: str) -> str:
    h = host.lower()
    if ":" in h and not h.startswith("["):
        return f"[{h}]"
    return h


def normalize_url(raw: str | None) -> str | None:
    """Normalize an EverOS engine URL matching `config.js`:
    strip userinfo, lowercase host, strip default ports (:80/:443), reject control chars."""
    if not isinstance(raw, str):
        return None
    v = raw.strip()
    if not v or _CTRL_RE.search(v):
        return None
    if not _SCHEME_RE.match(v):
        v = f"http://{v}"
    try:
        parsed = urllib.parse.urlsplit(v)
        port = parsed.port
    except ValueError:
        return None
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        return None
    host = _format_host(parsed.hostname)
    default_port = 80 if scheme == "http" else 443
    netloc = f"{host}:{port}" if (port is not None and port != default_port) else host
    path = parsed.path.rstrip("/")
    return urllib.parse.urlunsplit((scheme, netloc, path, "", ""))


def _origin(url: str) -> tuple[str, str, int]:
    p = urllib.parse.urlsplit(url)
    scheme = p.scheme.lower()
    host = (p.hostname or "").lower()
    port = p.port if p.port is not None else (443 if scheme == "https" else 80)
    return (scheme, host, port)
