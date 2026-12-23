"""Translate service tool replies and the supported missing-session retry signal."""

from __future__ import annotations

import json
import re
from typing import Any

from ...ports.service import Record
from .privacy import includes_credential, includes_invitation

_DENIED = ("forbidden", "unauthorized", "unauthenticated", "permission_denied")


def project_material(response: Record) -> Record | None:
    """A read refusal takes precedence over material from the other source."""
    if response.get("denied"):
        return {"denied": True}
    try:
        row = json.loads(response.get("text", ""))
    except (ValueError, TypeError):
        return None
    if not isinstance(row, dict):
        return None
    row = row.get("structuredContent", row)
    if not isinstance(row, dict):
        return None
    if row.get("code") in _DENIED:
        return {"denied": True}
    return row if response.get("ok") is True else None


def public_message(text: str, key: str, fallback: str) -> str:
    """Do not echo a credential returned by an upstream service."""
    if includes_credential(text) or includes_invitation(text):
        return fallback
    if (
        key
        and key in text
        and (len(key) >= 8 or re.search(r"(?<!\w)" + re.escape(key) + r"(?!\w)", text))
    ):
        return fallback
    return text


def tool_reply(status: int, payload: Any, request_id: int, key: str) -> Record:
    """Allow unwrapped legacy replies, but reject conflicting or malformed envelopes."""
    invalid = {"ok": False, "text": "EverOS: could not verify the tool response."}
    if status in (401, 403):
        invalid["denied"] = True
    if not isinstance(payload, dict):
        return invalid
    if (
        "id" in payload
        and (type(payload["id"]) is not int or payload["id"] != request_id)
        or "jsonrpc" in payload
        and (payload["jsonrpc"] != "2.0" or "id" not in payload)
    ):
        return invalid
    error = payload.get("error")
    if not 200 <= status < 300 or error is not None:
        message = error.get("message") if isinstance(error, dict) else error
        text = message if isinstance(message, str) and message else f"HTTP {status}"
        return {
            "ok": False,
            **(
                {"denied": True}
                if status in (401, 403)
                or (isinstance(error, dict) and error.get("code") in _DENIED)
                else {}
            ),
            "text": public_message(f"EverOS: {text}", key, invalid["text"]),
        }
    result = payload.get("result")
    if (
        not isinstance(result, dict)
        or not result
        or type(result.get("isError", False)) is not bool
    ):
        return invalid
    blocks = result.get("content", [])
    if not isinstance(blocks, list) or any(not isinstance(b, dict) for b in blocks):
        return invalid
    if "content" not in result and not isinstance(
        result.get("structuredContent"), dict
    ):
        return invalid
    texts = [
        b["text"]
        if isinstance(b.get("text"), str)
        else json.dumps(b, ensure_ascii=False)
        for b in blocks
    ]
    text = "\n".join(texts).strip() or json.dumps(result, ensure_ascii=False)
    details = result.get("structuredContent")
    if isinstance(details, dict) and details.get("code") in _DENIED:
        return {**invalid, "denied": True}
    if not public_message(text, key, ""):
        return invalid
    return {"ok": not result.get("isError", False), "text": text}


def is_missing_calling_session(out: Any) -> bool:
    if not isinstance(out, dict) or out.get("ok") is not False:
        return False
    text = out.get("text")
    if not isinstance(text, str):
        return False
    try:
        parsed = json.loads(text)
    except ValueError:
        return False
    return (
        isinstance(parsed, dict)
        and parsed.get("code") == "not_found"
        and isinstance(parsed.get("message"), str)
        and "Calling session not found" in parsed["message"]
    )
