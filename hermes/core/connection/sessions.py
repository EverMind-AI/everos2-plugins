"""Map a host conversation to a stable service identifier and retries."""

from __future__ import annotations

import hashlib
import re

_CLIENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def valid_client_id(value: object) -> bool:
    return isinstance(value, str) and bool(_CLIENT_ID_RE.fullmatch(value))


def session_id_for(host_session_id: str | None) -> str:
    """Map any host session ID (e.g. 70-char `local-<sha256>` or gateway `tg:...`)
    to a valid EverOS ClientId (`^[A-Za-z0-9_-]{1,64}$`), matching `state.js`."""
    raw = (host_session_id or "").strip()
    if _CLIENT_ID_RE.fullmatch(raw):
        return raw
    return f"h{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:40]}"


def next_engine_session_id(base_id: str, attempt: int) -> str:
    """Deterministic replacement engine session ID after HTTP 410 Gone, matching `state.js`."""
    if not isinstance(attempt, int) or attempt < 2:
        raise ValueError("invalid session attempt")
    suffix = f"-r{attempt}"
    return f"{session_id_for(base_id)[: 64 - len(suffix)]}{suffix}"


def belongs_to_session(host_session_id: str, engine_id: object) -> bool:
    """Accept the original ID or one of this same conversation's 410 retries."""
    if not isinstance(engine_id, str) or not _CLIENT_ID_RE.fullmatch(engine_id):
        return False
    base = session_id_for(host_session_id)
    if engine_id == base:
        return True
    _, _, suffix = engine_id.rpartition("-r")
    if not suffix.isdecimal() or int(suffix) < 2:
        return False
    return next_engine_session_id(base, int(suffix)) == engine_id
