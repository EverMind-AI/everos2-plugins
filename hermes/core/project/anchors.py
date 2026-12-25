"""Normalize repository identifiers without querying a working directory."""

from __future__ import annotations

import hashlib
import re
import sys
import urllib.parse
from os.path import normpath

from ...ports.client import EverosError
from ..connection.addresses import _SCHEME_RE
from ..connection.sessions import valid_client_id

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
    """Conflicting repository and path matches pause before opening a session."""
    ids = {pid for anchor in anchors for pid in matches[anchor]}
    if len(ids) > 1:
        raise EverosError("Ambiguous project anchors")
    if ids:
        return next(iter(ids)), None
    return None, [hashlib.sha256(a.encode("utf-8")).hexdigest() for a in anchors]


def valid_anchor(anchor: object) -> bool:
    return (
        isinstance(anchor, dict)
        and anchor.get("kind") in ("path", "git_remote")
        and isinstance(anchor.get("value"), str)
        and bool(anchor["value"].strip())
        and len(anchor["value"]) <= 512
    )


def valid_project_anchors(project: object) -> list[dict[str, str]] | None:
    if not isinstance(project, dict):
        return None
    anchors = project.get("anchors")
    if (
        not isinstance(anchors, list)
        or project.get("has_more")
        or project.get("next_cursor")
        or not all(valid_anchor(anchor) for anchor in anchors)
    ):
        return None
    return anchors


def anchor_matches(anchors: list[str]) -> dict[str, set[str]]:
    """Group only known macOS aliases, without probing server-provided paths."""
    matches: dict[str, set[str]] = {a: set() for a in anchors}
    if sys.platform == "darwin":
        for key in anchors:
            if key.startswith(("path=/private/var/", "path=/private/tmp/")):
                matches[key.replace("path=/private/", "path=/", 1)] = matches[key]
    return matches


def match_project_anchors(
    anchors: list[str], projects: list[dict[str, object]]
) -> tuple[str | None, list[str] | None] | None:
    """Match local checkout anchors against inline project anchors from identity.

    Returns `None` when any project lacks validated inline anchors so the caller
    falls back to per-project anchor lookups (older services or malformed replies
    fail closed there).
    """
    if not anchors:
        raise EverosError("The current folder is unknown")
    matches = anchor_matches(anchors)
    for project in projects:
        pid = project.get("id") if isinstance(project, dict) else None
        if not valid_client_id(pid):
            raise EverosError("Could not verify the project list")
        project_anchors = valid_project_anchors(project)
        if project_anchors is None:
            return None
        for anchor in project_anchors:
            match = matches.get(anchor_key(anchor["kind"], anchor["value"].strip()))
            if match is not None:
                match.add(pid)
    return matched_destination(anchors, matches)
