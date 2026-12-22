"""Normalize repository identifiers without querying a working directory."""

from __future__ import annotations

import hashlib
import re
import urllib.parse
from os.path import normpath

from ...ports.client import EverosError
from ..connection.addresses import _SCHEME_RE

_SCP_GIT_RE = re.compile(r"^(?:[^@/\s]+@)?([^:/\s]+):(.+)$")


def _strip_git_path(raw_path: str) -> str:
    p = raw_path.strip().strip("/")
    if p.endswith(".git"):
        p = p[:-4].rstrip("/")
    return p


def normalize_git_remote(raw: str | None) -> str | None:
    """Normalize a git remote URL matching `anchors.js` and `domain/projects.py`."""
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    if _SCHEME_RE.match(s):
        try:
            parsed = urllib.parse.urlsplit(s)
        except ValueError:
            return None
        scheme = parsed.scheme.lower()
        if scheme == "file":
            p = parsed.path.rstrip("/")
            if p.endswith(".git"):
                p = p[:-4].rstrip("/")
            return p or None
        host = (parsed.hostname or "").lower()
        path = _strip_git_path(parsed.path)
        if not host or not path:
            return None
        return f"{host}/{path}"
    m = _SCP_GIT_RE.match(s)
    if m:
        host = m.group(1).lower()
        path = _strip_git_path(m.group(2))
        return f"{host}/{path}" if host and path else None
    if s.startswith("/") or s.startswith("./") or s.startswith("../"):
        p = normpath(s).rstrip("/")
        if p.endswith(".git"):
            p = p[:-4].rstrip("/")
        return p or None
    return None


def valid_anchor_hashes(values: object) -> bool:
    return (
        isinstance(values, list)
        and 1 <= len(values) <= 2
        and all(isinstance(v, str) and re.fullmatch(r"[a-f0-9]{64}", v) for v in values)
    )


def anchor_key(kind: str, value: str) -> str:
    """Accept a repository URL and the already normalized host/path form."""
    if kind == "git_remote":
        value = normalize_git_remote(value) or value
    elif kind == "path":
        value = value.rstrip("/\\") or value[:1]
    return f"{kind}={value}"


def matched_destination(
    anchors: list[str], matches: dict[str, set[str]]
) -> tuple[str | None, list[str] | None]:
    """Respect checkout order. An ambiguous match must never become personal."""
    for anchor in anchors:
        ids = matches[anchor]
        if ids:
            if len(ids) != 1:
                raise EverosError("Ambiguous project anchors")
            return next(iter(ids)), None
    return None, [hashlib.sha256(a.encode("utf-8")).hexdigest() for a in anchors]
