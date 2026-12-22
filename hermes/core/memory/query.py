"""Bounded agent queries. Prior turns cannot displace the current request."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Sequence
from typing import Any

from ...ports.client import AGENT_NAME
from ...ports.privacy import CredentialFormats
from ..onboarding.credentials import redact_invitations
from .tokens import _estimate_history_tokens

AGENT_QUERY_MAX_CHARS = 4096
HISTORY_MAX_CHARS = 3000
HISTORY_MAX_TOKENS = 4096


def _json_inner_len(text: str) -> int:
    return len(json.dumps(text, ensure_ascii=False)) - 2


def _cut_json_head(text: str, room: int) -> str:
    if room <= 0 or not text:
        return ""
    if _json_inner_len(text) <= room:
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if _json_inner_len(text[:mid]) <= room:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo]


def _cut_json_tail(text: str, room: int) -> str:
    if room <= 0 or not text:
        return ""
    if _json_inner_len(text) <= room:
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if _json_inner_len(text[len(text) - mid :]) <= room:
            lo = mid
        else:
            hi = mid - 1
    return text[len(text) - lo :] if lo > 0 else ""


_NOISE_TAGS = (
    "system-reminder|ide_selection|command-name|command-message|command-args|"
    "local-command-stdout|local-command-caveat|everos_memory|attachment|"
    "function_results|tool_result|task-notification|ide_opened_file|"
    "amux_terminal_context|amux_output_style|environment_context"
)
_PAIRED_NOISE = re.compile(rf"<({_NOISE_TAGS})\b[^>]*>.*?</\1>", re.I | re.S)
_STRAY_NOISE = re.compile(rf"</?({_NOISE_TAGS})\b[^>]*>", re.I)


def _query_text(formats: CredentialFormats, /, text: str) -> str:
    plain = _STRAY_NOISE.sub("", _PAIRED_NOISE.sub("", text))
    return redact_invitations(formats, plain).strip()


def _pack_history(
    formats: CredentialFormats,
    /,
    before: Sequence[tuple[str, str]],
    fits_envelope: Callable[[list[list[str]]], bool],
) -> list[list[str]]:
    """Keep whole exchanges, clipping only the newest when it alone is too large."""
    turns: list[list[list[str]]] = []
    for pair in before:
        if not isinstance(pair, (list, tuple)) or len(pair) < 2:
            continue
        role = "agent" if pair[0] == "assistant" else pair[0]
        if role not in ("user", "agent") or not isinstance(pair[1], str):
            continue
        text = _query_text(formats, pair[1])
        if not text:
            continue
        if role == "user" or not turns:
            turns.append([])
        turn = turns[-1]
        if turn and turn[-1][0] == "agent":
            turn.pop()
        turn.append([role, text])

    def fits(pairs: list[list[str]]) -> bool:
        return (
            sum(len(text) for _, text in pairs) <= HISTORY_MAX_CHARS
            and fits_envelope(pairs)
            and sum(_estimate_history_tokens(text) for _, text in pairs)
            <= HISTORY_MAX_TOKENS
        )

    result: list[list[str]] = []
    for turn in reversed(turns):
        candidate = turn + result
        if fits(candidate):
            result = candidate
            continue
        if result:
            break
        low, high = 1, HISTORY_MAX_CHARS // 2
        while low <= high:
            side = (low + high) // 2
            clipped = [
                [
                    role,
                    text
                    if len(text) <= 2 * side + 1
                    else text[:side] + "\u2026" + text[-side:],
                ]
                for role, text in turn
            ]
            if fits(clipped):
                result = clipped
                low = side + 1
            else:
                high = side - 1
        break
    return result


def build_agent_query(
    formats: CredentialFormats,
    /,
    *,
    message: str,
    session: str = "",
    host: str = AGENT_NAME,
    cwd: str = "",
    before: Sequence[tuple[str, str]] = (),
    compactions: int = 0,
    at: str = "",
    limit: int = AGENT_QUERY_MAX_CHARS,
) -> str | None:
    """Build the structured `{"agent_memory":1,...}` JSON envelope within `limit` chars."""
    clean_msg = _query_text(formats, str(message or ""))
    if not clean_msg:
        return None
    norm_cmp = (
        compactions
        if isinstance(compactions, int)
        and not isinstance(compactions, bool)
        and compactions >= 0
        else 0
    )
    norm_at = str(at or "").strip()

    def _make(said: str, earlier: list[list[str]]) -> str:
        payload: dict[str, Any] = {
            "agent_memory": 1,
            "session": str(session or ""),
            "host": str(host or ""),
            "cwd": str(cwd or ""),
            "compactions": norm_cmp,
        }
        if norm_at:
            payload["at"] = norm_at
        payload["message"] = said
        payload["before"] = earlier
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))

    shell_len = len(_make("", []))
    room = limit - shell_len
    if room <= 0:
        return None

    msg = clean_msg
    max_msg = min(room, max(32, (room * 3) // 5))
    if _json_inner_len(msg) > max_msg:
        head_room = (max_msg * 4) // 5
        tail_room = max_msg - head_room
        msg = _cut_json_head(msg, head_room) + _cut_json_tail(msg, tail_room)
    if not msg.strip():
        return None

    earlier = _pack_history(
        formats, before or (), lambda pairs: len(_make(msg, pairs)) <= limit
    )
    encoded = _make(msg, earlier)
    return encoded if len(encoded) <= limit else None
