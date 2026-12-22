"""Decide whether a requested operation may run and what local context it may send."""

from __future__ import annotations

from typing import Any

from ..memory.guard import permits_request
from .permissions import personal_tool_denial
from .routing import ToolCall, bind_call

_PRIMARY_REQUIRED = {
    "everos_join": (
        "EverOS: everos_join is only allowed in primary user sessions, "
        "not subagent or background contexts."
    ),
    "everos_recording_settings": "Use a primary project conversation.",
    "everos_session_project": "Use a primary conversation.",
    "everos_connector": "Connect in a primary user session first.",
    "everos_project_init": "Connect in a primary user session first.",
}


def project_activity_allowed(state: dict[str, Any], *, primary: bool) -> bool:
    """Background project checks and suggestions never run in a private session."""
    return bool(
        primary
        and state["upload"]
        and not state.get("target_paused")
        and state["destination"] != "personal"
    )


def same_tool_context(before: dict[str, Any], current: dict[str, Any]) -> bool:
    """Re-opening the client must not authorize a previously prepared request."""
    return (
        permits_request(current, before["privacy_gen"])
        and (
            not before.get("identity") or current.get("identity") == before["identity"]
        )
        and current["engine_id"] == before["engine_id"]
        and current["destination"] == before["destination"]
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
) -> ToolCall:
    """Use trusted session facts only. The service still checks project permissions.

    Pausing automatic recording alone does not prohibit an explicit read.
    A user-disabled session, in contrast, allows only local status reporting.
    """
    if tool == "everos_status" and (
        state.get("upload") is not True or state.get("target_paused")
    ):
        return ToolCall({}, False, omit_workspace=True, reason="local_status")
    if state.get("upload") is not True:
        return ToolCall(
            {},
            False,
            denial="EverOS: upload is off; the user can resume with /everos:on.",
            reason="upload_off",
        )
    denial = personal_tool_denial(tool, arguments, state, own_session)
    if denial:
        return ToolCall({}, False, denial=denial, reason="personal_only")
    if state.get("target_paused") and not (
        tool == "everos_join" and arguments == {"code": "connections"}
    ):
        return ToolCall(
            {}, False, denial="Session target changed.", reason="target_paused"
        )
    if tool in _PRIMARY_REQUIRED and (
        not primary or (tool == "everos_session_project" and not has_session)
    ):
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
        state,
        own_session=own_session,
        has_session=has_session,
        opened=opened,
        known=known,
        project=project,
    )
