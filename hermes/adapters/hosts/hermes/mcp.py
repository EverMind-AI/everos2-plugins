"""Adapt authorized native calls to MCP without leaking session context on unrelated reads."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from ....application.controls import guarded_client
from ....application.guarded_client import GuardedClient
from ....application.introduction import joined_context
from ....assembly import service
from ....core.tools.access import (
    _SUBAGENT_ALLOWED_TOOLS,
    project_activity_allowed,
    same_tool_context,
)
from ....core.tools.permissions import read_target
from ....core.tools.routing import (
    ToolCall,
    may_repair,
    may_strip_missing_session,
    policy_paused_retry_allowed,
    repair_field,
    retry_denial,
)
from ....ports.client import ClientConfig, EverosError
from ....ports.memory import ControlBlockedError, PolicyPausedError
from .handoff import allow_claim
from .interaction import active_conversation
from .schemas import TOOL_SCHEMAS
from .tool_names import _NATIVE_TO_MCP
from .workflows import welcome

_is_missing_calling_session = service.missing_session

if TYPE_CHECKING:
    from .provider import NativeProvider


def call_mcp(
    provider: NativeProvider,
    tool_name: str,
    args: dict[str, Any],
    state: dict[str, Any],
    sid: str,
    cwd: str | None,
    cfg: ClientConfig,
    client: GuardedClient,
    gen: int,
    call: ToolCall,
) -> str:
    mcp_tool = _NATIVE_TO_MCP.get(tool_name)
    if mcp_tool is None:
        raise NotImplementedError(
            f"Provider {provider.name} does not handle tool {tool_name}"
        )

    mcp_args = call.arguments.copy()
    own_sid = state.get("engine_id") or provider._engine_sid(sid)
    if mcp_tool == "memory_search":
        properties = next(
            tool["parameters"]["properties"]
            for tool in TOOL_SCHEMAS
            if tool["name"] == tool_name
        )
        if args.keys() - properties.keys():
            return json.dumps(
                {"ok": False, "message": "Unsupported memory_search argument."}
            )
        mcp_args["tier"] = args.get("tier", cfg.tier)
        mcp_args["track"] = args.get("track", cfg.track)
        for key in ("tier", "track"):
            if mcp_args[key] not in properties[key]["enum"]:
                return json.dumps({"ok": False, "message": f"Invalid search {key}."})
        mcp_args["query"] = str(args.get("query") or "")
        if "top_k" in mcp_args:
            top_k_val = mcp_args["top_k"]
            if not isinstance(top_k_val, bool):
                mcp_args["top_k"] = int(top_k_val)
        if "budget" in mcp_args and mcp_args["budget"] is not None:
            budget_val = mcp_args["budget"]
            if not isinstance(budget_val, dict):
                return json.dumps(
                    {"ok": False, "message": "Expected budget to be an object."}
                )
            for bk, bv in budget_val.items():
                if bk not in ("max_chars", "max_ms"):
                    return json.dumps(
                        {"ok": False, "message": f"Unsupported budget field: {bk}."}
                    )
                if bv is None:
                    continue
                bmax = 1_000_000 if bk == "max_chars" else 60_000
                if (
                    isinstance(bv, bool)
                    or not isinstance(bv, int)
                    or bv < 1
                    or bv > bmax
                ):
                    return json.dumps(
                        {
                            "ok": False,
                            "message": f"Expected budget.{bk} to be an integer in 1..{bmax}.",
                        }
                    )
        if not mcp_args.get("project_id"):
            mcp_args.pop("project_id", None)
    is_write = mcp_tool not in _SUBAGENT_ALLOWED_TOOLS

    def _blocked_response(err: ControlBlockedError, *, mcp_call: bool = False) -> str:
        if is_write and mcp_call and err.after_send:
            return json.dumps(
                {
                    "ok": False,
                    "message": (
                        "EverOS: session privacy or connection changed while this write was in flight. "
                        "Verify whether it took effect before retrying."
                    ),
                }
            )
        return json.dumps(
            {
                "ok": False,
                "message": str(err)
                or "Session privacy settings changed. Retry this request.",
            }
        )

    with provider._lock:
        guarded = mcp_tool.startswith("task") and sid in provider._handoff_turn
        guard = provider._handoff_turn.get(sid)
    if guarded:
        allowed = allow_claim(client, guard, gen, sid, state, mcp_tool, mcp_args)
        with provider._lock:
            if (
                not allowed
                or provider._session_id != sid
                or provider._cfg_gen != gen
                or provider._handoff_turn.get(sid) is not guard
            ):
                return json.dumps(
                    {
                        "ok": False,
                        "message": "Only the verified new conversation may claim this pending handoff once.",
                    }
                )
            # Reserve the only attempt before dispatch, even if delivery is uncertain.
            provider._handoff_turn[sid] = None
    try:
        out = client.call_mcp_tool(mcp_tool, mcp_args, cwd=cwd)
    except ControlBlockedError as err:
        return _blocked_response(err, mcp_call=True)
    if guarded:
        # Never retry an acceptance without its original session or fresh checks.
        return json.dumps(out, ensure_ascii=False)
    retry_field = repair_field(mcp_tool, call, own_sid)
    if retry_field and provider._is_missing_calling_session(out):
        retry_dispatched = False
        try:
            controls = provider._controls(sid, cfg)
            latest = controls.read()
            if may_repair(latest, state["privacy_gen"], primary=provider._primary):
                repair_client = guarded_client(service, cfg, controls, latest)
                with provider._lock:
                    provider._opened_sessions.discard(sid)
                    provider._engine_session_ids[sid] = latest["engine_id"]
                mode = "work" if cfg.memory == "agent_memory" else None
                policy_paused = False
                healed_sid = None
                healed_project = None
                try:
                    healed_sid, healed_project = provider._ensure_session(
                        repair_client,
                        sid,
                        mode=mode,
                        expected_gen=gen,
                        force_open=True,
                        mark_blocked_history=False,
                    )
                except PolicyPausedError as paused_err:
                    if not policy_paused_retry_allowed(paused_err.reason):
                        raise
                    policy_paused = True
                after = controls.read()
                if (
                    not may_repair(
                        after, state["privacy_gen"], primary=provider._primary
                    )
                    or after["destination"] != state["destination"]
                    or (policy_paused and after["engine_id"] != state["engine_id"])
                    or (not policy_paused and after["engine_id"] != healed_sid)
                ):
                    return json.dumps(
                        {
                            "ok": False,
                            "message": "Session privacy settings changed. Retry this request.",
                        }
                    )
                if policy_paused:
                    pinned_project = (
                        call.bound_project
                        or after.get("project_id")
                        or after.get("initial_project")
                    )
                    reason = retry_denial(
                        call.bound_project, args.get("project_id"), pinned_project
                    )
                    if reason:
                        return json.dumps({"ok": False, "message": reason})
                    retry_args = {
                        **{k: v for k, v in mcp_args.items() if k != retry_field},
                        "project_id": pinned_project,
                    }
                    retry_dispatched = True
                    out = repair_client.call_mcp_tool(mcp_tool, retry_args, cwd=cwd)
                else:
                    reason = retry_denial(
                        call.bound_project, args.get("project_id"), healed_project
                    )
                    if reason:
                        return json.dumps({"ok": False, "message": reason})
                    retry_args = {
                        **mcp_args,
                        "project_id": healed_project,
                        retry_field: healed_sid,
                    }
                    retry_dispatched = True
                    out = repair_client.call_mcp_tool(mcp_tool, retry_args, cwd=cwd)
            elif may_strip_missing_session(
                latest, state["privacy_gen"], primary=provider._primary
            ) and same_tool_context(state, latest):
                pinned_project = (
                    call.bound_project
                    or latest.get("project_id")
                    or latest.get("initial_project")
                )
                reason = retry_denial(
                    call.bound_project, args.get("project_id"), pinned_project
                )
                if reason:
                    return json.dumps({"ok": False, "message": reason})
                retry_args = {
                    **{k: v for k, v in mcp_args.items() if k != retry_field},
                    "project_id": pinned_project,
                }
                retry_dispatched = True
                out = client.call_mcp_tool(mcp_tool, retry_args, cwd=cwd)
        except ControlBlockedError as err:
            return _blocked_response(err, mcp_call=retry_dispatched)
        except (EverosError, TimeoutError, OSError):
            pass
    used = read_target(mcp_tool, mcp_args)
    if (
        project_activity_allowed(state, primary=provider._primary)
        and isinstance(out, dict)
        and out.get("ok")
        and used
        and cfg.subject
    ):
        pinned = (
            state.get("project_id")
            or state.get("initial_project")
            or call.bound_project
        )
        details = welcome(
            cfg,
            joined_context(cfg, used),
            pinned,
            prior=(mcp_tool, mcp_args, out),
            active=lambda: active_conversation(
                provider, sid, state["privacy_gen"], expected_project=pinned
            ),
        )
        if details:
            out = {**out, "welcome": details}
    return json.dumps(out, ensure_ascii=False)
