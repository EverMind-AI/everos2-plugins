"""Translate native messages into eligible, stable turns. Never replay injected context or invitation payloads."""

from __future__ import annotations

import hashlib
import json
import math
import re
import time
from typing import Any

from ....assembly import service
from ....core.memory.capture import MessageEvidence, authorized_start
from .cleanup import _cleanup_indices
from .history import read_host_history
from .join_prompts import is_join_tool

_API_KEY_RE = service.key_pattern
_INVITE_CODE_RE = service.invitation_pattern

_MEMORY_CONTEXT_BLOCK_RE = re.compile(
    r"<\s*memory-context\s*>[\s\S]*?<\s*/\s*memory-context\s*>", re.I
)
_EVEROS_MEMORY_BLOCK_RE = re.compile(
    r"<\s*everos_memory\s*>[\s\S]*?<\s*/\s*everos_memory\s*>", re.I
)

_TOOL_RESULT_MAX_CHARS = 8000

_MAX_CONTENT_CHARS = 250_000  # safely below 1 MiB UTF-8 even for 4-byte chars
_CONTROL_RE = re.compile(
    r"^(?:[/$]everos:|/?everos\s+)(off|on|personal|status|sync|web|confirm|profile)(?:\s|$)",
    re.I,
)


def _current_history(
    messages: list[dict[str, Any]], since: float
) -> list[dict[str, Any]]:
    start = len(messages)
    while start > 0 and (_message_time_ms(messages[start - 1]) or 0) > since:
        start -= 1
    return messages[start:]


def _eligible_turns(
    messages: list[dict[str, Any]], since: float
) -> list[dict[str, Any]]:
    facts = (
        MessageEvidence(
            row.get("role") == "user",
            _message_time_ms(row),
            bool(row.get("_compressed_summary")),
        )
        if isinstance(row, dict)
        else MessageEvidence(False, None, False)
        for row in messages
    )
    start = authorized_start(facts, since)
    return messages[start:] if start is not None else []


def _message_time_ms(message: dict[str, Any]) -> float | None:
    value = message.get("timestamp")
    if (
        type(value) in (int, float)
        and 0 < value < 253402300800000
        and math.isfinite(value)
    ):
        return value if value > 100_000_000_000 else value * 1000
    return None


def _now_ms() -> int:
    return int(time.time() * 1000)


def _redact_invite_codes(text: str) -> str:
    return service.redact(text)


def _redact_tool_arguments(fn_name: str, args_str: str) -> str:
    """Mask credentials in tool calls and remove raw codes from private join arguments."""
    redacted = _redact_invite_codes(args_str)
    if not is_join_tool(fn_name):
        return redacted
    try:
        parsed = json.loads(redacted)
        if isinstance(parsed, dict) and parsed.get("code"):
            parsed["code"] = "[redacted-invite-code]"
            return json.dumps(parsed, ensure_ascii=False)
    except Exception:
        return '{"code": "[redacted-invite-code]"}'
    return redacted


def _strip_injected_memory(text: str) -> str:
    """Strip matched <memory-context>...</memory-context> and <everos_memory>...</everos_memory>
    blocks anywhere in the text (including trailing multimodal parts), while preserving
    unclosed tags quoted by the user."""
    t = _MEMORY_CONTEXT_BLOCK_RE.sub("", text)
    t = _EVEROS_MEMORY_BLOCK_RE.sub("", t)
    return t.strip()


def _truncate_middle(text: str, max_chars: int = _TOOL_RESULT_MAX_CHARS) -> str:
    if len(text) <= max_chars:
        return text
    keep = max(100, (max_chars - 40) // 2)
    cut = len(text) - keep * 2
    return f"{text[:keep]}\n... [{cut} chars omitted] ...\n{text[-keep:]}"


def _extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for block in content:
        if isinstance(block, str) and block.strip():
            parts.append(block.strip())
        elif isinstance(block, dict):
            if block.get("type") in ("text", "input_text", "output_text"):
                val = block.get("text")
                if isinstance(val, str) and val.strip():
                    parts.append(val.strip())
            elif isinstance(block.get("content"), str) and block["content"].strip():
                parts.append(block["content"].strip())
    return "\n".join(parts).strip()


def _stable_id(prefix: str, seed: str) -> str:
    digest = hashlib.sha256(f"{prefix}:{seed}".encode()).hexdigest()[:32]
    return f"{prefix}_{digest}"


def _last_user_turn_start(messages: list[dict[str, Any]]) -> int:
    for idx in range(len(messages) - 1, -1, -1):
        msg = messages[idx]
        if isinstance(msg, dict) and str(msg.get("role") or "").lower() == "user":
            return idx
    return len(messages)


def _has_earlier_turn(
    messages: list[dict[str, Any]] | None, *, before_reply: bool = False
) -> bool:
    """The host may persist the current user prompt before calling prefetch."""
    user_seen = False
    for row in messages or ():
        if row.get("role") == "user":
            if user_seen:
                return True
            user_seen = True
        elif before_reply and row.get("role") == "assistant":
            return True
    return False


def _host_has_earlier_turn(
    session_id: str, hermes_home: str, *, before_reply: bool
) -> bool:
    try:
        history = read_host_history(session_id, hermes_home)
    except ModuleNotFoundError as error:
        if error.name != "hermes_state":
            raise
        # Standalone hosts can still provide a transcript or an explicit resume.
        return False
    return _has_earlier_turn(history, before_reply=before_reply)


def _content_fingerprint(
    role: str, content: str, calls: list[dict[str, Any]] | None = None
) -> str:
    h = hashlib.sha256()
    h.update(role.encode("utf-8"))
    h.update(b"\x00")
    h.update(content.encode("utf-8"))
    if calls:
        for c in calls:
            h.update(b"\x01")
            h.update(str(c.get("id") or "").encode("utf-8"))
            fn = c.get("function") if isinstance(c.get("function"), dict) else {}
            h.update(b":")
            h.update(str(fn.get("name") or "").encode("utf-8"))
    return h.hexdigest()[:24]


def _prefix_fingerprints(
    prefix_messages: list[dict[str, Any]],
) -> list[tuple[str, str]]:
    """Sequence of (role, fingerprint) for a transcript prefix, used to detect
    in-place splices such as Hermes micro-compaction."""
    fps: list[tuple[str, str]] = []
    for msg in prefix_messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "").lower()
        if role == "user":
            text = _strip_injected_memory(_extract_text(msg.get("content")))
            if text:
                fps.append(
                    ("user", _content_fingerprint("user", _redact_invite_codes(text)))
                )
        elif role == "assistant":
            text = _redact_invite_codes(_extract_text(msg.get("content")))
            calls = _normalize_tool_calls(msg.get("tool_calls"))
            if text or calls:
                fps.append(
                    ("assistant", _content_fingerprint("assistant", text, calls))
                )
        elif role == "tool":
            call_id = msg.get("tool_call_id") or msg.get("call_id")
            if call_id:
                fps.append(("tool", _content_fingerprint("tool", str(call_id)[:256])))
    return fps


def _extract_prior_occurrences(
    prefix_messages: list[dict[str, Any]],
) -> dict[tuple[str, str], int]:
    """Count prior (role, content_fingerprint) occurrences so message_ids remain
    deterministic across retries, resumes, and rewinds without volatile turn counters."""
    counts: dict[tuple[str, str], int] = {}
    for role, fp in _prefix_fingerprints(prefix_messages):
        if role in ("user", "assistant"):
            key = (role, fp)
            counts[key] = counts.get(key, 0) + 1
    return counts


def _normalize_tool_calls(
    raw_calls: Any, *, fallback_prefix: str = "call"
) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []
    if not isinstance(raw_calls, list):
        return calls
    for idx, tc in enumerate(raw_calls):
        if not isinstance(tc, dict):
            continue
        fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
        fn_name = fn.get("name") or tc.get("name")
        if not fn_name:
            continue
        name_str = str(fn_name)[:256]
        raw_args = fn.get("arguments", tc.get("arguments", {}))
        args_str = (
            raw_args
            if isinstance(raw_args, str)
            else json.dumps(
                raw_args if raw_args is not None else {}, ensure_ascii=False
            )
        )
        args_redacted = _truncate_middle(
            _redact_tool_arguments(name_str, args_str), _MAX_CONTENT_CHARS
        )
        call_id = str(tc.get("id") or f"{fallback_prefix}_{idx}")[:256]
        calls.append(
            {
                "id": call_id,
                "type": "function",
                "function": {"name": name_str, "arguments": args_redacted},
            }
        )
    return calls


def _map_turn_messages(
    raw_messages: list[dict[str, Any]],
    *,
    user_id: str,
    user_name: str | None = None,
    agent_id: str,
    engine_session_id: str,
    start_index: int = 0,
    epoch: int = 0,
    min_ts: int | None = None,
    known_call_ids: set[str] | None = None,
) -> list[dict[str, Any]]:
    if service.includes_credential([user_id, user_name, agent_id]):
        return []
    out: list[dict[str, Any]] = []
    base_ts = max(_now_ms(), (min_ts + 1) if min_ts is not None else 0)
    epoch_tag = f":e{epoch}" if epoch else ""

    # Test original tool names before dropping private tool arguments, or a
    # cleanup action containing credentials could leave the rest of its turn.
    removed = _cleanup_indices(raw_messages)
    skipped: set[str] = set()
    command_turn = False
    for idx, msg in enumerate(raw_messages):
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "").lower()
        if role == "user":
            command_turn = bool(
                _CONTROL_RE.match(
                    _strip_injected_memory(_extract_text(msg.get("content")))
                )
            )
        if command_turn or msg.get("_compressed_summary") or idx in removed:
            continue
        calls = _normalize_tool_calls(
            msg.get("tool_calls"), fallback_prefix=f"call_{start_index + idx}"
        )
        if service.includes_credential(msg) or any(
            is_join_tool(c["function"]["name"]) for c in calls
        ):
            skipped.update(c["id"] for c in calls)
            continue
        if (
            role == "tool"
            and (msg.get("tool_call_id") or msg.get("call_id")) in skipped
        ):
            continue
        ts = _message_time_ms(msg)
        if ts is None:
            ts = out[-1]["timestamp"] + 1 if out else base_ts + idx
        ts = int(ts)
        abs_idx = start_index + idx
        host_id = msg.get("message_uid") or msg.get("_row_id")
        identity = (
            f"{engine_session_id}:host:{host_id}"
            if host_id
            else f"{engine_session_id}{epoch_tag}:i{abs_idx}"
        )

        if role == "user":
            text = _strip_injected_memory(_extract_text(msg.get("content")))
            if not text:
                continue
            redacted = _truncate_middle(_redact_invite_codes(text), _MAX_CONTENT_CHARS)
            fp = _content_fingerprint("user", redacted)
            mid = _stable_id("u", f"{identity}:{fp}")
            row: dict[str, Any] = {
                "message_id": mid,
                "role": "user",
                "sender_id": user_id[:256],
                "content": redacted,
                "timestamp": ts,
            }
            if user_name:
                row["sender_name"] = user_name[:256]
            out.append(row)
        elif role == "assistant":
            text = _truncate_middle(
                _redact_invite_codes(_extract_text(msg.get("content"))),
                _MAX_CONTENT_CHARS,
            )
            if not text and not calls:
                continue
            fp = _content_fingerprint("assistant", text, calls)
            mid = _stable_id("a", f"{identity}:{fp}")
            row = {
                "message_id": mid,
                "role": "assistant",
                "sender_id": agent_id[:256],
                "content": text,
                "timestamp": ts,
            }
            if calls:
                row["tool_calls"] = calls
            out.append(row)
        elif role == "tool":
            call_id = msg.get("tool_call_id") or msg.get("call_id")
            if not call_id:
                continue
            text = _truncate_middle(_extract_text(msg.get("content")))
            if not text:
                continue
            call_id_str = str(call_id)[:256]
            mid = _stable_id(
                "t",
                f"{identity}:{call_id_str}"
                if host_id
                else f"{engine_session_id}{epoch_tag}:{call_id_str}",
            )
            out.append(
                {
                    "message_id": mid,
                    "role": "tool",
                    "sender_id": agent_id[:256],
                    "tool_call_id": call_id_str,
                    "content": _redact_invite_codes(text),
                    "timestamp": ts,
                }
            )

    # Drop orphan tool messages whose call_id is absent from this turn (and any cached prefix).
    known_calls = set(known_call_ids or ())
    for m in out:
        if m["role"] == "assistant":
            for c in m.get("tool_calls", []):
                known_calls.add(c["id"])
    filtered = [
        m for m in out if m["role"] != "tool" or m.get("tool_call_id") in known_calls
    ]
    return filtered
