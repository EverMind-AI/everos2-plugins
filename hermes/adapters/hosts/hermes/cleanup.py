"""Recognize native and wrapped memory cleanup requests so they cannot be re-saved."""

from __future__ import annotations

import json
import re
from typing import Any

_MEMORY_CLEANUP_TOOL_RE = re.compile(
    r"^(?:mcp_everos_everos_|mcp_everos_|everos_)?memory_(?:audit|purge|correct|correct_batch)$",
    re.I,
)
_MCP_DISPATCH_TOOL_RE = re.compile(
    r"^(?:call_mcp_tool|use_mcp_tool|mcp_call|calldynamictool)$", re.I
)
_CODE_RUNNER_TOOL_RE = re.compile(r"^(?:exec|code_execution|js_repl|run_code)$", re.I)
_CODE_CLEANUP_REF_RE = re.compile(
    r"\b(?:tools\s*(?:\.\s*|\[\s*['\"])|mcp__[\w-]+__|mcp_everos_(?:everos_)?)(?:[\w-]+__)?(?:everos_)?memory_(?:audit|purge|correct|correct_batch)\b",
    re.I,
)


def _unwrap_string(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if len(text) >= 2 and text.startswith('"') and text.endswith('"'):
        try:
            decoded = json.loads(text)
            if isinstance(decoded, str):
                text = decoded.strip()
        except ValueError:
            pass
    return text


def _is_memory_cleanup_tool(name: Any) -> bool:
    raw = _unwrap_string(name)
    if not raw:
        return False
    tail = re.split(r"__|[.:/]", raw)[-1]
    return bool(_MEMORY_CLEANUP_TOOL_RE.match(tail))


def _is_wrapped_memory_cleanup_call(name: Any, raw_args: Any) -> bool:
    if not isinstance(name, str) or not name:
        return False
    tail = re.split(r"__|[.:/]", name)[-1]
    if _MCP_DISPATCH_TOOL_RE.match(tail):
        parsed = raw_args
        if isinstance(raw_args, str):
            try:
                parsed = json.loads(raw_args)
            except ValueError:
                parsed = None
        if isinstance(parsed, dict):
            raw_server = (
                parsed.get("ServerName")
                or parsed.get("server_name")
                or parsed.get("namespace")
                or parsed.get("server")
            )
            server = _unwrap_string(raw_server)
            if server and "everos" not in server.lower():
                return False
            return any(
                _is_memory_cleanup_tool(parsed.get(k))
                for k in ("ToolName", "toolName", "tool_name", "tool", "name")
            )
        return False
    if _CODE_RUNNER_TOOL_RE.match(tail):
        text = raw_args if isinstance(raw_args, str) else json.dumps(raw_args or "")
        return bool(_CODE_CLEANUP_REF_RE.search(text))
    return False


def _has_memory_cleanup_call(msg: dict[str, Any]) -> bool:
    calls = msg.get("tool_calls")
    if not isinstance(calls, list):
        return False
    for c in calls:
        if not isinstance(c, dict):
            continue
        fn = c["function"] if isinstance(c.get("function"), dict) else {}
        name = fn.get("name") or c.get("name")
        args = fn.get("arguments", c.get("arguments"))
        if _is_memory_cleanup_tool(name) or _is_wrapped_memory_cleanup_call(name, args):
            return True
    return False


def _cleanup_indices(messages: list[dict[str, Any]]) -> set[int]:
    """Find complete cleanup turns by position even if Hermes reuses a row object."""
    removed: set[int] = set()
    start = 0
    dirty = False
    for index, row in enumerate(messages):
        if not isinstance(row, dict):
            continue
        if str(row.get("role", "")).lower() == "user":
            if dirty:
                removed.update(range(start, index))
            start = index
            dirty = False
        dirty = dirty or _has_memory_cleanup_call(row)
    if dirty:
        removed.update(range(start, len(messages)))
    return removed


def _omit_memory_cleanup_turns(
    messages: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Drop any user-bounded turn that invokes a memory cleanup/audit/edit tool."""
    removed = _cleanup_indices(messages)
    return [row for index, row in enumerate(messages) if index not in removed]
