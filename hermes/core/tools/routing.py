"""Bind tool calls to the conversation that issued them, including retries."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from ..memory.guard import permits_request
from .permissions import is_other_project_read, requires_project_scope

_NO_PROJECT = "EverOS: this session has no team project. Start a project session to use team tools."
_MISMATCH = (
    "EverOS: the requested project or session differs from this conversation. "
    "Check the destination."
)


@dataclass(frozen=True)
class ToolCall:
    arguments: dict[str, Any]
    project_scoped: bool
    bound_project: str | None = None
    omit_workspace: bool = False
    denial: str | None = None
    reason: Literal[
        "allowed",
        "local_status",
        "target_paused",
        "personal_only",
        "primary_required",
        "no_project",
        "target_mismatch",
    ] = "allowed"

    @property
    def allowed(self) -> bool:
        return self.denial is None


def session_field(tool: str) -> str:
    return "caller_session_id" if tool == "memory_search" else "session"


def bind_call(
    tool: str,
    arguments: dict[str, Any],
    state: dict[str, Any],
    *,
    own_session: str,
    has_session: bool,
    opened: bool,
    known: bool,
    project: str | None,
    primary: bool = True,
) -> ToolCall:
    """A known empty binding must never be replaced by the current directory."""
    args = arguments.copy()
    if not primary and (args.get("session") or args.get("caller_session_id")):
        return ToolCall(
            args,
            requires_project_scope(tool, args),
            denial=_MISMATCH,
            reason="target_mismatch",
        )
    destination = state["destination"]
    confirmed = state.get("personal_confirmed") is True
    can_send = primary and has_session and (destination != "personal" or confirmed)
    scoped = requires_project_scope(tool, args)
    if not scoped or destination not in ("project", "auto"):
        if (
            not scoped
            and tool == "memory_search"
            and can_send
            and (opened or confirmed)
        ):
            args.setdefault("caller_session_id", own_session)
        return ToolCall(args, scoped, omit_workspace=destination == "personal")

    if destination == "project":
        known, project = True, state.get("project_id")
    elif not known and ("initial_project" in state or "project_id" in state):
        known = True
        project = (
            state["project_id"]
            if "project_id" in state
            else state.get("initial_project")
        )
    if is_other_project_read(tool, args, project):
        # The service authorizes an explicit read without the caller's local context.
        return ToolCall(args, scoped, project, omit_workspace=True)
    if not known:
        return ToolCall(args, scoped)
    if not project:
        reason = (
            "EverOS: this session needs a project binding. Refresh the session."
            if destination == "project"
            else _NO_PROJECT
        )
        return ToolCall(args, scoped, denial=reason, reason="no_project")

    target = args.get("project_id")
    field = session_field(tool)
    session = args.get(field)
    if (target and target not in ("current", project)) or (
        tool != "memory_audit" and session and (not primary or session != own_session)
    ):
        return ToolCall(
            args, scoped, project, denial=_MISMATCH, reason="target_mismatch"
        )
    args["project_id"] = project
    has_remote_session = opened or bool(
        state.get("sent")
        or state.get("opened")
        or (
            destination == "auto"
            and "project_id" in state
            and "privacy_parent" not in state
        )
    )
    if tool != "memory_audit" and can_send:
        if state.get("upload", True) or has_remote_session:
            args[field] = own_session
        else:
            args.pop(field, None)
    return ToolCall(args, scoped, project)


def repair_field(tool: str, call: ToolCall, own_session: str) -> str | None:
    """Only a failed call carrying this session may try to restore its binding."""
    field = session_field(tool)
    if (
        call.allowed
        and call.project_scoped
        and not call.omit_workspace
        and tool != "memory_audit"
        and own_session
        and call.arguments.get(field) == own_session
    ):
        return field
    return None


def may_repair(state: dict[str, Any], generation: int, *, primary: bool = True) -> bool:
    return (
        primary
        and permits_request(state, generation)
        and state["destination"]
        in (
            "project",
            "auto",
        )
    )


def may_strip_missing_session(
    state: dict[str, Any], generation: int, *, primary: bool = True
) -> bool:
    """When upload is off, an already-opened remote session that was purged may
    retry once with pinned project_id and without the missing session ID,
    never opening a new recording session."""
    return (
        primary
        and not state.get("upload", True)
        and not state.get("target_paused")
        and state["privacy_gen"] == generation
        and state["destination"] in ("project", "auto")
    )


def policy_paused_retry_allowed(reason: str) -> bool:
    """Explicit calls may retry without a session only when project auto-recording is paused."""
    return reason in ("read_only", "project_off")


def retry_denial(
    bound_project: str | None, target: str | None, recovered: str | None
) -> str | None:
    if not recovered:
        return _NO_PROJECT
    if (bound_project and recovered != bound_project) or (
        target and target not in ("current", recovered)
    ):
        return _MISMATCH
    return None
