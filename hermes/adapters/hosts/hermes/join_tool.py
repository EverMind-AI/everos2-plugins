"""Handle a private invitation only in the primary, still-authorized conversation."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from ....assembly import local, service
from ....core.tools.access import decide_tool_access, same_tool_context
from .automation import automation_review
from .interaction import active_conversation
from .workflows import redeem_invite, welcome

if TYPE_CHECKING:
    from .provider import NativeProvider


def join_tool(
    provider: NativeProvider,
    args: dict[str, Any],
    sid: str,
    state: dict[str, Any],
    cwd: str | None,
) -> str:
    if (
        args.keys()
        - {
            "code",
            "action",
            "expectedTarget",
            "expectedProject",
            "name",
            "email",
        }
        or not isinstance(args.get("code"), str)
        or not args["code"].strip()
        or any(
            not isinstance(value, str) or service.includes_credential(value)
            for key, value in args.items()
            if key != "code"
        )
    ):
        return json.dumps(
            {"ok": False, "message": "Invalid join request. Nothing submitted."}
        )
    # Joining has its own credential lock. It sends no session content
    # and must not prevent a concurrent pause from taking effect.
    with provider._controls(sid).locked() as latest:
        current = decide_tool_access(
            "everos_join",
            args,
            latest,
            own_session=latest["engine_id"],
            primary=provider._primary,
        )
        if not current.allowed or not same_tool_context(
            state, latest, allow_target_paused=(args == {"code": "connections"})
        ):
            return json.dumps(
                {
                    "ok": False,
                    "message": "EverOS: join cancelled because privacy settings changed.",
                }
            )
    res = redeem_invite(
        review=True,
        offer_switch=True,
        invitation_session=local.digest(sid)
        if active_conversation(provider, sid, state["privacy_gen"], require_upload=False)
        else None,
        action=args.get("action", "join"),
        expected_project=args.get("expectedProject"),
        expected_target=args.get("expectedTarget"),
        raw_code=str(args.get("code") or ""),
        name=args.get("name"),
        email=args.get("email"),
        force=False,
        cwd=cwd,
    )
    data = res.get("data") or {}
    if (
        res.get("ok")
        and args.get("action", "join") == "join"
        and data.get("status") == "joined"
    ):
        with provider._lock:
            pinned = (
                state.get("project_id")
                or state.get("initial_project")
                or provider._project_by_session.get(sid)
            )
        # Refresh only if the actual credential changed. Do not reset
        # a live project session after a preview or repeat invitation.
        current, active, _ = provider._client_with_gen()
        if active:
            res.update(automation_review(current.lang, {}))
            details = welcome(
                current,
                data,
                pinned,
                cwd=cwd,
                invitation_session=local.digest(sid),
                active=lambda: active_conversation(
                    provider, sid, state["privacy_gen"], expected_project=pinned
                ),
            )
            if details:
                # Older native clients consume these top-level fields.
                res.update(
                    {
                        k: v
                        for k, v in details.items()
                        if k not in ("source_status", "sources")
                    }
                )
                res["welcome"] = details
    return json.dumps(res, ensure_ascii=False)
