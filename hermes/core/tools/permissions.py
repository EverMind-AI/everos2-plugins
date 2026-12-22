"""Restrict personal tools and cross-project reads using normalized operations."""

from __future__ import annotations

import re
from typing import Any

_PERSONAL_TOOLS = frozenset(
    {"memory_search", "read", "raw_read", "memory_rule", "memory_rule_set"}
)

_TEAM_MCP_TOOLS = frozenset(
    {
        "read",
        "navigation",
        "board",
        "current",
        "decide",
        "push",
        "wiki_create",
        "task",
        "task_handoff",
        "task_deliver",
    }
)
_PROJECT_READS = frozenset({"read", "navigation", "board", "current", "memory_search"})
_PERSONAL_READ_REF_RE = re.compile(r"^\s*(?:memory|session)\s*:", re.I)


def _concrete(value: Any) -> bool:
    return value is not None and value != ""


def _foreign_session_filter(filters: Any, own_session: str | None) -> bool:
    if isinstance(filters, list):
        return any(_foreign_session_filter(item, own_session) for item in filters)
    if not isinstance(filters, dict):
        return False
    for key, value in filters.items():
        if key != "session_id":
            if _foreign_session_filter(value, own_session):
                return True
            continue
        if own_session and value == own_session:
            continue
        if (
            own_session
            and isinstance(value, dict)
            and len(value) == 1
            and value.get("eq") == own_session
        ):
            continue
        return True
    return False


def _is_own_session_ref(ref: Any, confirmed_own: str | None) -> bool:
    if not confirmed_own or not isinstance(ref, str):
        return False
    trimmed = ref.strip()
    if ":" not in trimmed:
        return False
    prefix, target = trimmed.split(":", 1)
    return prefix.strip().lower() == "session" and target.strip() == confirmed_own


def personal_tool_denial(
    tool: str,
    args: dict[str, Any],
    state: dict[str, Any],
    own_session: str,
) -> str | None:
    if state.get("destination") != "personal":
        return None
    if tool == "everos_status":
        return None
    if tool == "everos_join":
        return "EverOS: personal mode does not allow project/team tools or everos_join."
    confirmed_own = own_session if state.get("personal_confirmed") is True else None
    scope_val = args.get("scope")
    project_scope = (
        _concrete(args.get("project_id"))
        or args.get("scope_kind") == "project"
        or scope_val == "project"
        or (isinstance(scope_val, dict) and scope_val.get("kind") == "project")
    )
    unsafe_search = tool == "memory_search" and (
        (
            _concrete(args.get("caller_session_id"))
            and (not confirmed_own or args.get("caller_session_id") != confirmed_own)
        )
        or _foreign_session_filter(args.get("filters"), confirmed_own)
    )
    refs_val = args.get("refs")
    has_refs = len(refs_val) > 0 if isinstance(refs_val, list) else bool(refs_val)
    unsafe_read = tool == "read" and (
        not _is_own_session_ref(args.get("ref"), confirmed_own)
        or has_refs
        or (_concrete(args.get("session")) and args.get("session") != confirmed_own)
    )
    unsafe_raw_read = tool == "raw_read" and (
        not confirmed_own or args.get("session_id") != confirmed_own
    )
    scope_kind = args.get("scope_kind")
    scope_id = args.get("scope_id")
    bad_rule_scope = (
        (_concrete(scope_kind) and scope_kind != "subject")
        or _concrete(scope_id)
    )
    unsafe_rule = tool == "memory_rule" and (
        args.get("action") != "set"
        or _concrete(args.get("rule_id"))
        or _concrete(args.get("id"))
        or bad_rule_scope
    )
    unsafe_rule_set = tool == "memory_rule_set" and (
        _concrete(args.get("rule_id")) or bad_rule_scope
    )
    if (
        tool in _PERSONAL_TOOLS
        and not project_scope
        and not unsafe_search
        and not unsafe_read
        and not unsafe_raw_read
        and not unsafe_rule
        and not unsafe_rule_set
    ):
        return None
    return (
        "EverOS: personal mode does not allow project/team tools, project overrides, "
        "rule listings, or arbitrary-id memory or session access."
    )


def requires_project_scope(mcp_tool: str, mcp_args: dict[str, Any]) -> bool:
    refs_val = mcp_args.get("refs")
    has_refs = len(refs_val) > 0 if isinstance(refs_val, list) else bool(refs_val)
    personal_read = (
        mcp_tool == "read"
        and not has_refs
        and isinstance(mcp_args.get("ref"), str)
        and bool(_PERSONAL_READ_REF_RE.match(mcp_args["ref"]))
    )
    return (mcp_tool in _TEAM_MCP_TOOLS and not personal_read) or (
        mcp_tool in {"memory_search", "memory_audit"}
        and _concrete(mcp_args.get("project_id"))
        and mcp_args.get("project_id") != "*"
        and not isinstance(mcp_args.get("project_id"), list)
    )


def read_target(mcp_tool: str, mcp_args: dict[str, Any]) -> str | None:
    """Recognize an explicit, single project for reads only."""
    target = mcp_args.get("project_id")
    if (
        mcp_tool in _PROJECT_READS
        and isinstance(target, str)
        and target.strip()
        and target not in ("current", "*")
    ):
        return target
    return None


def is_other_project_read(
    mcp_tool: str, mcp_args: dict[str, Any], bound_project: str | None
) -> bool:
    target = read_target(mcp_tool, mcp_args)
    return bool(
        target
        and target != bound_project
        and not mcp_args.get("session")
        and not mcp_args.get("caller_session_id")
    )
