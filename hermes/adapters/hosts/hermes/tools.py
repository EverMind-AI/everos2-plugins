"""Gate native requests before dispatch to join, status, workspace or MCP tools."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from ....application.controls import subagent_read_client
from ....application.workspace import Workspace
from ....assembly import local, service
from ....core.connection.identity import matches_client
from ....core.connection.session_binding import connection_key
from ....core.project.workspace import WorkspaceError
from ....core.tools.access import (
    decide_tool_access,
    effective_state,
    same_tool_context,
)
from ....core.tools.workspace import PROJECT_TOOLS
from ....ports.client import EverosError
from ....ports.memory import ControlBlockedError
from .assembly import native
from .connection_summary import _SWITCH_HINT, use_chinese
from .interaction import recording_current, recording_response
from .join_prompts import _PENDING_APPROVAL, _REJECTED_KEY, OWNER_HINT
from .join_prompts import notice as application_notice
from .join_tool import join_tool
from .mcp import call_mcp
from .onboarding_feedback import onboarding_feedback
from .scope_tools import SCOPE_TOOL, SESSION_PROJECT_TOOL
from .status import status_tool
from .tool_names import _NATIVE_TO_MCP
from .workflows import (
    assign_project,
    choose_recording,
    pairing_status,
    resume_applications,
)
from .workspace_review import WorkspaceReview

if TYPE_CHECKING:
    from .provider import NativeProvider


def _state_fingerprint(snap: dict[str, Any] | None) -> tuple[Any, ...]:
    if snap is None:
        return ("auto", False, False, False, None, False, None)
    return (
        snap.get("destination", "auto"),
        bool(snap.get("target_paused")),
        bool(snap.get("personal_confirmed")),
        "project_id" in snap,
        snap.get("project_id"),
        "initial_project" in snap,
        snap.get("initial_project"),
    )


def handle_tool_call(
    provider: NativeProvider, tool_name: str, args: dict[str, Any], **kwargs: Any
) -> str:
    args = args if isinstance(args, dict) else {}
    if tool_name not in ("everos_join", "everos_status") or "view" not in args:
        return _dispatch(provider, tool_name, args)
    if args["view"] != "onboarding" or args.get("language", "en") not in ("zh", "en"):
        return json.dumps({"ok": False, "message": "Invalid onboarding arguments."})
    # Keep presentation options out of the access check and invitation payload.
    payload = dict(args)
    payload.pop("view")
    if tool_name == "everos_status" and "confirmation" in payload:
        if payload.pop("confirmation") not in ("clicked", "not_clicked"):
            return json.dumps({"ok": False, "message": "Invalid confirmation answer."})
    if tool_name == "everos_join":
        payload.pop("language", None)
    zh = use_chinese(args.get("language") or local.profiles.inspect_client_config().lang)
    result = json.loads(_dispatch(provider, tool_name, payload))
    return json.dumps(onboarding_feedback(tool_name, result, args, zh=zh), ensure_ascii=False)


def _dispatch(provider: NativeProvider, tool_name: str, args: dict[str, Any]) -> str:
    with provider._lock:
        host_session = provider._session_id
        is_primary = provider._primary
        parent_session_id = provider._parent_session_id
    sid = host_session or "hermes-session"
    if tool_name == "everos_status" and (
        args.keys() - {"purpose", "project_id", "language"}
        or args.get("language", "en") not in ("zh", "en")
        or args.get("purpose", "status") not in ("status", "continue")
        or any(
            not isinstance(v, str)
            or not v.strip()
            or len(v) > 1024
            or service.includes_credential(v)
            for v in args.values()
        )
    ):
        return json.dumps({"ok": False, "message": "Invalid status request."})
    inspect_cfg = local.profiles.inspect_client_config()
    initial_conn = connection_key(inspect_cfg)
    initial_binding = inspect_cfg.binding
    try:
        if is_primary:
            state = provider._controls(sid).read()
            parent_state = None
        else:
            # TODO: inherit parent session privacy automatically once Hermes host always
            # passes parent_session_id to subagent initialize().
            # Use pure read-only _inspect_controls() so subagent checks never lock,
            # restore_session, reconcile-save, or mutate child/parent state files.
            own_snap = provider._inspect_controls(sid, inspect_cfg)
            state = (
                own_snap
                if own_snap is not None
                else local.sessions(inspect_cfg, sid).default()
            )
            parent_state = (
                provider._inspect_controls(parent_session_id, inspect_cfg)
                if parent_session_id and parent_session_id != sid
                else None
            )
    except (ControlBlockedError, OSError) as error:
        return json.dumps({"ok": False, "message": str(error)})
    initial_own_fp = _state_fingerprint(state if is_primary else own_snap)
    initial_parent_fp = _state_fingerprint(parent_state)
    own_sid = state.get("engine_id") or provider._engine_sid(sid)
    with provider._lock:
        call = decide_tool_access(
            _NATIVE_TO_MCP.get(tool_name, tool_name),
            args,
            state,
            own_session=own_sid,
            has_session=bool(host_session),
            opened=(
                is_primary
                and (
                    sid in provider._opened_sessions or sid in provider._wrote_sessions
                )
            ),
            known=is_primary and sid in provider._project_by_session,
            project=provider._project_by_session.get(sid) if is_primary else None,
            primary=is_primary,
            parent_state=parent_state,
        )
    if call.reason == "local_status":
        shown = effective_state(state, parent_state, primary=is_primary)
        return json.dumps(
            {
                "ok": True,
                "upload": shown["upload"],
                "connection": "target_paused",
                "target_paused": True,
                "capture": "paused",
                "recall": "paused",
                "destination": shown["destination"],
                "message": _SWITCH_HINT,
            }
        )
    if call.reason == "target_paused":
        return json.dumps(
            {
                "ok": False,
                "target_paused": True,
                "capture": "paused",
                "recall": "paused",
                "message": _SWITCH_HINT,
            }
        )
    if not call.allowed:
        return json.dumps({"ok": False, "message": call.denial})
    cwd = None if call.omit_workspace else provider._resolve_cwd()
    if tool_name == "everos_join":
        return join_tool(provider, args, sid, state, cwd)
    if tool_name == SCOPE_TOOL["name"]:
        result = choose_recording(
            local.profiles.inspect_client_config(),
            args,
            lambda details, action: recording_response(
                provider, sid, state["privacy_gen"], details, action
            ),
            active=lambda: recording_current(provider, sid, state["privacy_gen"]),
        )
        return json.dumps(result, ensure_ascii=False)

    if (
        tool_name == "everos_connector"
        and args.get("action") == "list"
        and not args.get("project_id")
        and args != {"action": "list"}
    ):
        return json.dumps(
            {
                "ok": False,
                "message": "List accessible projects with action=list alone.",
            }
        )
    checked_applications = []
    if (
        provider._primary
        and not state.get("target_paused")
        and state["destination"] != "personal"
    ):
        if tool_name == "everos_status":
            checked_applications = provider._check_progress(args.get("project_id"))
        elif isinstance(args.get("project_id"), str):
            checked_applications = resume_applications(
                "project_use", project_id=args["project_id"]
            )
            if any(row["status"] != "joined" for row in checked_applications):
                return json.dumps(
                    {
                        "ok": False,
                        "message": application_notice(
                            checked_applications,
                            zh=use_chinese(local.profiles.inspect_client_config().lang),
                        ),
                        "applications": checked_applications,
                    }
                )

    def _recheck_subagent_privacy(target_cfg: Any) -> str | None:
        if (
            connection_key(target_cfg) != initial_conn
            or target_cfg.binding != initial_binding
            or target_cfg.profile_error
            or target_cfg.needs_approval
        ):
            return "Connection changed. Retry this request."
        try:
            latest_own_snap = provider._inspect_controls(sid, target_cfg)
            latest_own = (
                latest_own_snap
                if latest_own_snap is not None
                else local.sessions(target_cfg, sid).default()
            )
            latest_parent = (
                provider._inspect_controls(parent_session_id, target_cfg)
                if parent_session_id and parent_session_id != sid
                else None
            )
        except (ControlBlockedError, OSError) as error:
            return str(error)
        check = decide_tool_access(
            _NATIVE_TO_MCP.get(tool_name, tool_name),
            call.arguments,
            latest_own,
            own_session=own_sid,
            has_session=bool(host_session),
            opened=False,
            known=False,
            project=None,
            primary=False,
            parent_state=latest_parent,
        )
        if not check.allowed:
            return check.denial
        if (
            _state_fingerprint(latest_own_snap) != initial_own_fp
            or _state_fingerprint(latest_parent) != initial_parent_fp
        ):
            return "Parent session privacy settings changed. Retry this request."
        return None

    if not is_primary:
        cfg = local.profiles.inspect_client_config()
        pre_denial = _recheck_subagent_privacy(cfg)
        if pre_denial:
            return json.dumps({"ok": False, "message": pre_denial})
        if not cfg.connected:
            return json.dumps(
                {
                    "ok": False,
                    "message": f"EverOS is not connected yet. Call everos_join with your invite code ({service.invite_example}) first.",
                },
                ensure_ascii=False,
            )
        with provider._lock:
            gen = provider._cfg_gen
        try:
            raw_client = subagent_read_client(service, cfg, state)
        except (ControlBlockedError, OSError) as error:
            return json.dumps({"ok": False, "message": str(error)})
        raw_out = call_mcp(
            provider, tool_name, args, state, sid, cwd, cfg, raw_client, gen, call
        )
        post_denial = _recheck_subagent_privacy(local.profiles.inspect_client_config())
        if post_denial:
            return json.dumps({"ok": False, "message": post_denial})
        return raw_out

    cfg, client, gen = provider._client_with_gen(require_upload=False)
    # Checking an application may have yielded to a user privacy command.
    # The new client protects future calls, but did not observe the original one.
    if client is not None:
        try:
            current = client.capture_state(sid)
        except (ControlBlockedError, OSError) as error:
            return json.dumps({"ok": False, "message": str(error)})
        if not same_tool_context(state, current):
            return json.dumps(
                {
                    "ok": False,
                    "message": "Session privacy settings changed. Retry this request.",
                }
            )
    notice = application_notice(checked_applications, zh=use_chinese(cfg.lang))
    setup = any(tool["name"] == tool_name for tool in PROJECT_TOOLS)
    if tool_name == SESSION_PROJECT_TOOL["name"]:
        return json.dumps(
            assign_project(cfg, provider._controls(sid, cfg), cwd, args),
            ensure_ascii=False,
        )
    identity: dict[str, Any] = {}
    if setup or (tool_name == "everos_status" and cfg.connected):
        try:
            if not client:
                raise WorkspaceError("Connect in a primary user session first.")
            identity = client.identity()
            if identity.get("management"):
                return json.dumps(
                    {"ok": False, "connection": "management", "message": OWNER_HINT}
                )
            if not matches_client(identity, cfg):
                raise WorkspaceError("Identity mismatch. Check the saved connection.")
            if setup:
                with provider._lock:
                    pinned = (
                        state.get("project_id")
                        or state.get("initial_project")
                        or provider._project_by_session.get(sid)
                    )

                def current() -> bool:
                    if local.profiles.inspect_client_config() != cfg:
                        return False
                    snapshot = client.capture_state(sid)
                    with provider._lock:
                        return (
                            provider._primary
                            and provider._session_id == host_session
                            and provider._cfg_gen == gen
                            and same_tool_context(state, snapshot)
                            and pinned
                            == (
                                snapshot.get("project_id")
                                or snapshot.get("initial_project")
                                or provider._project_by_session.get(sid)
                            )
                        )

                review = WorkspaceReview(current)
                result = Workspace(client, identity, pinned, ports=native).run(
                    tool_name,
                    args,
                    cwd,
                    ask=lambda details, action: recording_response(
                        provider, sid, state["privacy_gen"], details, action
                    ),
                    active=current,
                    present=review.present,
                )
                if service.includes_credential(result) or (
                    cfg.key and cfg.key in json.dumps(result)
                ):
                    raise WorkspaceError("Sensitive response omitted.")
                if review.url and result.get("status") == "awaiting_confirmation":
                    result.update(
                        review_url=review.url,
                        message="Open the private link once. Only the person may apply the change. Do not repeat the link, retry, or claim success. Expires in two minutes.",
                    )
                return json.dumps(result, ensure_ascii=False)
        except (WorkspaceError, ControlBlockedError, EverosError) as error:
            if tool_name == "everos_status":
                pair = pairing_status(cfg)
                if pair:
                    return json.dumps(
                        {
                            "ok": True,
                            "connected": False,
                            "capture": "not_verified",
                            "recall": "not_verified",
                            "applications": checked_applications,
                            **pair,
                        }
                    )
                reason = service.classify_failure(error)
                pending = reason == "pending_approval"
                rejected = reason == "rejected"
                return json.dumps(
                    {
                        "ok": pending or bool(notice),
                        "connected": False,
                        "capture": "paused" if pending else "not_verified",
                        "recall": "paused" if pending else "not_verified",
                        "applications": checked_applications,
                        "connection": "pending_approval"
                        if pending
                        else "rejected"
                        if rejected
                        else "unverified",
                        "message": notice
                        or (
                            _PENDING_APPROVAL
                            if pending
                            else _REJECTED_KEY
                            if rejected
                            else "Check the service address, identity and VPN. Your connection was kept."
                        ),
                    }
                )
            message = (
                str(error)
                if isinstance(error, WorkspaceError)
                else "Could not verify access. Check connection, scope and project permissions."
            )
            return json.dumps(
                {
                    "ok": False,
                    "message": message,
                    **service.workspace_failure(error),
                }
            )
    if tool_name == "everos_status":
        return status_tool(
            provider,
            cfg,
            client,
            args,
            sid,
            state,
            identity,
            checked_applications,
            notice,
        )
    if client is None:
        return json.dumps(
            {
                "ok": False,
                "message": f"EverOS is not connected yet. Call everos_join with your invite code ({service.invite_example}) first.",
            },
            ensure_ascii=False,
        )
    return call_mcp(provider, tool_name, args, state, sid, cwd, cfg, client, gen, call)
