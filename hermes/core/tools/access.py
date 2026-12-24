"""Decide whether a requested operation may run and what local context it may send.

INVARIANT: Recording switches (`/off`, pause, `outside_projects`, `project_ids`)
govern automatic hook recall/capture ONLY — never block MCP tools here based on
`state["upload"]`. MCP tools are restricted solely by scope isolation
(bound project / `/personal` / target switch / subagent role) and real-time server ACL.
"""

from __future__ import annotations

from typing import Any

from .permissions import personal_tool_denial
from .routing import ToolCall, bind_call

_SUBAGENT_ALLOWED_TOOLS = frozenset({"memory_search", "read", "board", "current"})

_PRIMARY_REQUIRED = {
    "everos_join": (
        "EverOS: everos_join is only allowed in primary user sessions, "
        "not subagent or background contexts."
    ),
    "everos_status": "Use a primary user session to check connection status.",
    "everos_recording_settings": "Use a primary project conversation.",
    "everos_session_project": "Use a primary conversation.",
    "everos_connector": "Connect in a primary user session first.",
    "everos_project_init": "Connect in a primary user session first.",
    "everos_project_history": "Use a primary user session to preview or import history.",
}

_SUBAGENT_WRITE_DENY = (
    "EverOS: only read-only memory tools (memory_search, read, board, current) "
    "are allowed in subagent sessions. Use a primary user session for write or "
    "setup operations."
)


def effective_state(
    state: dict[str, Any], parent_state: dict[str, Any] | None, *, primary: bool
) -> dict[str, Any]:
    if primary or parent_state is None:
        return state
    merged = dict(state)
    merged["upload"] = bool(state.get("upload") and parent_state.get("upload"))
    merged["target_paused"] = bool(
        state.get("target_paused") or parent_state.get("target_paused")
    )
    # Apply parent's project routing state atomically as a unit so a stale child
    # cache or binding can never reopen a non-project or differently scoped parent.
    parent_dest = parent_state.get("destination", "auto")
    is_personal = parent_dest == "personal" or state.get("destination") == "personal"
    parent_manual = not is_personal and parent_dest == "project"
    parent_no_project = (
        not is_personal
        and not parent_manual
        and (
            ("project_id" in parent_state and not parent_state.get("project_id"))
            or (
                "project_id" not in parent_state
                and "initial_project" in parent_state
                and not parent_state.get("initial_project")
            )
        )
    )
    parent_auto_project = (
        not is_personal
        and not parent_manual
        and not parent_no_project
        and bool(parent_state.get("project_id") or parent_state.get("initial_project"))
    )
    if is_personal:
        merged["destination"] = "personal"
        merged.pop("project_id", None)
        merged["initial_project"] = None
    elif parent_manual:
        merged["destination"] = "project"
        merged["project_id"] = parent_state.get("project_id")
        if "initial_project" in parent_state:
            merged["initial_project"] = parent_state["initial_project"]
        elif parent_state.get("project_id"):
            merged["initial_project"] = parent_state["project_id"]
    elif parent_no_project:
        merged["destination"] = "auto"
        merged["project_id"] = None
        merged["initial_project"] = None
    elif parent_auto_project:
        merged["destination"] = "auto"
        auto_id = parent_state.get("project_id") or parent_state.get("initial_project")
        merged["project_id"] = auto_id
        merged["initial_project"] = parent_state.get("initial_project", auto_id)
    return merged


def project_activity_allowed(state: dict[str, Any], *, primary: bool) -> bool:
    """Background project checks and suggestions never run in a private session."""
    return bool(
        primary
        and state["upload"]
        and not state.get("target_paused")
        and state["destination"] != "personal"
    )


def same_tool_context(
    before: dict[str, Any],
    current: dict[str, Any],
    *,
    allow_target_paused: bool = False,
) -> bool:
    """Re-opening the client must not authorize a request across scope changes."""
    target_ok = (
        bool(before.get("target_paused")) == bool(current.get("target_paused"))
        if allow_target_paused
        else not current.get("target_paused")
    )
    identity_ok = (
        current.get("identity") == before["identity"]
        if before.get("identity")
        else current.get("connection") == before.get("connection")
        and not current.get("identity")
    )
    return (
        target_ok
        and identity_ok
        and current["engine_id"] == before["engine_id"]
        and current["destination"] == before["destination"]
        and bool(before.get("personal_confirmed"))
        == bool(current.get("personal_confirmed"))
        and all(
            (key in before) == (key in current) and before.get(key) == current.get(key)
            for key in ("project_id", "initial_project")
        )
    )


def decide_tool_access(
    tool: str,
    arguments: dict[str, Any],
    state: dict[str, Any],
    *,
    own_session: str,
    has_session: bool = True,
    opened: bool = False,
    known: bool = False,
    project: str | None = None,
    primary: bool = True,
    parent_state: dict[str, Any] | None = None,
) -> ToolCall:
    """Use trusted session facts only. The service still checks project permissions.

    Automatic recording switches (`upload`) never disable explicit tool calls;
    only scope isolation (`/personal`, bound project, target switch, subagent
    role) and server ACL govern tool access.
    """
    if not primary and tool == "everos_status":
        return ToolCall(
            {},
            False,
            denial=_PRIMARY_REQUIRED["everos_status"],
            reason="primary_required",
        )
    effective = effective_state(state, parent_state, primary=primary)
    if tool == "everos_status":
        if effective.get("target_paused"):
            return ToolCall({}, False, omit_workspace=True, reason="local_status")
        return ToolCall({}, False, omit_workspace=True, reason="allowed")
    denial = personal_tool_denial(
        tool, arguments, effective, own_session if primary else ""
    )
    if denial:
        return ToolCall({}, False, denial=denial, reason="personal_only")
    if effective.get("target_paused") and not (
        tool == "everos_join" and arguments == {"code": "connections"}
    ):
        return ToolCall(
            {}, False, denial="Session target changed.", reason="target_paused"
        )
    if not primary and tool not in _SUBAGENT_ALLOWED_TOOLS:
        return ToolCall(
            {},
            False,
            denial=_PRIMARY_REQUIRED.get(tool, _SUBAGENT_WRITE_DENY),
            reason="primary_required",
        )
    if tool == "everos_session_project" and not has_session:
        return ToolCall(
            {}, False, denial=_PRIMARY_REQUIRED[tool], reason="primary_required"
        )
    if tool == "everos_join":
        # The private join path owns its input. Never put a code in the public
        # decision or in arguments meant for a remote project tool.
        return ToolCall({}, False)
    return bind_call(
        tool,
        {k: v for k, v in arguments.items() if v is not None},
        effective,
        own_session=own_session,
        has_session=has_session,
        opened=opened,
        known=known,
        project=project,
        primary=primary,
    )
