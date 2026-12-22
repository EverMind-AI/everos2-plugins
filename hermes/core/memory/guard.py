"""Check the current privacy generation and keep retry receipts free of transcript text."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

from ...ports.memory import ControlBlockedError


def permits_request(state: dict[str, Any], generation: int) -> bool:
    return bool(
        state["upload"]
        and not state.get("target_paused")
        and state["privacy_gen"] == generation
    )


def _receipt(mid: str, item: Any) -> list[int | str]:
    """Old entries contained entire rows. A pair cannot be replayed as a row by old plugins."""
    if isinstance(item, dict) and item.get("message_id") == mid:
        at = item.get("timestamp")
        payload = {k: v for k, v in item.items() if k != "timestamp"}
        encoded = json.dumps(
            payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        digest = hashlib.sha256(encoded.encode("utf-8")).hexdigest()
    elif isinstance(item, list) and len(item) == 2:
        at, digest = item
    else:
        raise ControlBlockedError("The pending message receipt is unreadable.")
    if (
        type(at) is not int
        or not 0 < at < 253402300800000
        or not isinstance(digest, str)
        or not re.fullmatch(r"[a-f0-9]{64}", digest)
    ):
        raise ControlBlockedError("The pending message receipt is unreadable.")
    return [at, digest]


def pending_receipts(pending: dict[str, Any]) -> dict[str, list[int | str]]:
    """Convert legacy uncommitted messages without keeping their bodies."""
    return {mid: _receipt(mid, row) for mid, row in pending.items()}


def prepare_batch(
    state: dict[str, Any], session_id: str, messages: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Reauthorize the caller's payload and reuse only the timestamp of an exact retry."""
    if session_id != state["engine_id"]:
        raise ControlBlockedError("The session changed before upload.")
    rows = []
    staged: dict[str, list[int | str]] = {}
    for row in messages:
        mid = state.get("aliases", {}).get(row["message_id"], row["message_id"])
        if mid in state["sent"]:
            continue
        row = {**row, "message_id": mid}
        receipt = _receipt(mid, row)
        if mid in state["pending"]:
            previous = _receipt(mid, state["pending"][mid])
            if receipt[1] != previous[1]:
                raise ControlBlockedError("The pending message changed before retry.")
            row["timestamp"] = previous[0]
            receipt = previous
        if mid in staged:
            if staged[mid] != receipt:
                raise ControlBlockedError("The batch contains conflicting message IDs.")
            continue
        staged[mid] = receipt
        rows.append(row)
    state["pending"].update(staged)
    return rows
