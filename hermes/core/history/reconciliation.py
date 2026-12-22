"""Match old remote IDs to the same local occurrence, never by position alone."""

from __future__ import annotations

import json
from collections import defaultdict, deque
from typing import Any


def _signature(row: dict[str, Any]) -> str:
    return json.dumps(
        [
            row.get("role"),
            row.get("sender_id"),
            row.get("content"),
            row.get("tool_calls") or [],
            row.get("tool_call_id") or None,
        ],
        sort_keys=True,
        ensure_ascii=False,
    )


def message_aliases(
    mapped: list[dict[str, Any]], remote: list[dict[str, Any]], existing: dict[str, str]
) -> dict[str, str]:
    """Consume each old occurrence at most once, even when text repeats."""
    local_ids = {row["message_id"] for row in mapped}
    reserved = local_ids.union(existing.values())
    available: dict[str, deque[str]] = defaultdict(deque)
    for row in remote:
        if row["message_id"] not in reserved:
            available[_signature(row)].append(row["message_id"])
            reserved.add(row["message_id"])
    remote_ids = {row["message_id"] for row in remote}
    aliases = existing.copy()
    for row in mapped:
        if row["message_id"] in remote_ids or row["message_id"] in aliases:
            continue
        matches = available.get(_signature(row))
        if matches:
            aliases[row["message_id"]] = matches.popleft()
    return aliases
