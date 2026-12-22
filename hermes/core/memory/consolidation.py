"""Decide which leaves may advance the consolidation watermark."""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Any

AGENT_LEAF_TYPES = ("state", "experience", "constraint")
_LEAF_TYPE_SET = frozenset(AGENT_LEAF_TYPES)
CONSOLIDATE_TIMEOUT_S = 3.0
CONSOLIDATE_FAIL_COOLDOWN_MS = 15 * 60 * 1000

_UUIDV7_HEX_RE = re.compile(r"^[0-9a-f]{32}$", re.I)


def uuidv7_timestamp_ms(item_id: str) -> int | None:
    if not isinstance(item_id, str) or not _UUIDV7_HEX_RE.fullmatch(item_id):
        return None
    ms = int(item_id[:12], 16)
    return ms if ms >= 1_000_000_000_000 else None


def _max_id(a: str | None, b: str | None) -> str | None:
    if not a:
        return b or None
    if not b:
        return a
    return b if b > a else a


def _parse_iso_ms(raw: str | None) -> int | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def _iso_from_ms(ms: int) -> str:
    return (
        datetime.fromtimestamp(ms / 1000.0, tz=UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def is_consolidation_supported(engine_status: dict[str, Any] | None) -> bool:
    if not isinstance(engine_status, dict) or not engine_status.get("ok"):
        return True
    raw = (
        engine_status.get("raw")
        if isinstance(engine_status.get("raw"), dict)
        else engine_status
    )
    strategies = raw.get("strategies")
    if isinstance(strategies, list):
        return "agent_memory.consolidate" in strategies
    return True


def is_own_daytime_leaf(item: dict[str, Any], subject_id: str | None) -> bool:
    if not isinstance(item, dict):
        return False
    item_id = item.get("id")
    if not isinstance(item_id, str) or not item_id:
        return False
    if item.get("type") not in _LEAF_TYPE_SET:
        return False
    status = item.get("status")
    if status is not None and status != "valid":
        return False
    source = item.get("source") if isinstance(item.get("source"), dict) else {}
    src_subject = source.get("subject")
    if subject_id and src_subject and src_subject != subject_id:
        return False
    src_session = source.get("session")
    return isinstance(src_session, str) and bool(src_session.strip())


def is_newer_than_watermark(
    item: dict[str, Any], watermark: dict[str, Any] | None
) -> bool:
    if not watermark:
        return True
    wm_id = watermark.get("lastWatermarkId")
    if isinstance(wm_id, str) and wm_id:
        return str(item.get("id") or "") > wm_id
    wm_since = watermark.get("lastConsolidatedAt")
    since_ms = _parse_iso_ms(wm_since) if isinstance(wm_since, str) else None
    if since_ms is not None:
        item_ms = uuidv7_timestamp_ms(str(item.get("id") or ""))
        if item_ms is None:
            source = item.get("source") if isinstance(item.get("source"), dict) else {}
            item_ms = _parse_iso_ms(source.get("at"))
        if item_ms is not None:
            return item_ms > since_ms
    return True
