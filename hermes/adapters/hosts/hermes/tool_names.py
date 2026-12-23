"""Translate native tool names before evaluating personal-mode rules."""

from __future__ import annotations

from typing import Any

from ....core.tools.permissions import personal_tool_denial

_NATIVE_TO_MCP: dict[str, str] = {
    "everos_memory_search": "memory_search",
    "everos_memory_audit": "memory_audit",
    "everos_memory_correct": "memory_correct",
    "everos_memory_purge": "memory_purge",
    "everos_memory_rule": "memory_rule",
    "everos_read": "read",
    "everos_project_context": "navigation",
    "everos_board": "board",
    "everos_current": "current",
    "everos_decide": "decide",
    "everos_push": "push",
    "everos_wiki_create": "wiki_create",
    "everos_task": "task",
    "everos_task_handoff": "task_handoff",
    "everos_task_deliver": "task_deliver",
}

_LOCAL_EVEROS_TOOLS = frozenset(
    {
        "everos_join",
        "everos_status",
        "everos_project_init",
        "everos_connector",
        "everos_recording_settings",
        "everos_session_project",
        "everos_project_history",
    }
)


def _normalize_hermes_tool_name(raw_name: str) -> str:
    low = raw_name.lower()
    if low.startswith("everos_") and low not in _LOCAL_EVEROS_TOOLS:
        return raw_name[len("everos_") :]
    return raw_name


def _check_personal_tool_allowed(
    tool_name: str,
    args: dict[str, Any],
    state: dict[str, Any],
    own_session: str,
) -> str | None:
    return personal_tool_denial(
        _normalize_hermes_tool_name(tool_name), args, state, own_session
    )
