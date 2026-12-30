"""Render completed host decisions. Never grant access or start another request."""

from __future__ import annotations

import re
from typing import Any

from ....assembly import service
from .onboarding_text import ONBOARDING_TEXT


def onboarding_feedback(
    tool: str, result: dict[str, Any], args: dict[str, Any], *, zh: bool
) -> dict[str, Any]:
    def say(key: str) -> str:
        return ONBOARDING_TEXT.get(key, ONBOARDING_TEXT["unverified"])[int(zh)]

    data = result.get("data") or {}
    output: dict[str, Any] = {"ok": bool(result.get("ok"))}
    automation = result.get("automation") or {}
    if automation.get("loaded_version"):
        output["automation"] = {
            k: automation[k] for k in ("loaded_version", "installation") if k in automation
        }
    if tool == "everos_join":
        status = data.get("status")
        if args.get("action") == "inspect" or args.get("code") == "connections":
            return result
        if status == "joined" and output["ok"]:
            joined_only = args.get("action") == "join_only"
            message = say("joined" if joined_only else "verified")
            if data.get("access") == "viewer":
                message += " " + say("readonly")
            output["message"] = message
            output.update({k: data[k] for k in ("project_id", "access") if k in data})
            output.update(service.status_fields(data))
            if result.get("welcome"):
                output["welcome"] = result["welcome"]
            elif not joined_only:
                output["action"] = "Check everos_status with purpose=continue and view=onboarding once for current memory scope."
            return output
        if status in ("awaiting_confirmation", "choose_target", "web_only") or result.get("pending"):
            # This is the host's private action, not a public or reusable link.
            output["action"] = result.get("message")
        if not result.get("stage"):
            outcome = status or result.get("reason") or "unverified"
            output["message"] = say("unverified" if outcome in ("verified", "joined") else outcome)
            return output

    original = next(
        (row for row in result.get("applications", []) if row.get("status") != "joined"),
        None,
    )
    if original:
        output["connection"] = original["status"]
        output["message"] = result.get("application_notice") or say(original["status"])
        return output
    state = result.get("pairing") or result
    stage = state.get("stage")
    connection = state.get("connection", "unverified")
    output["connection"] = connection
    if stage and stage not in ONBOARDING_TEXT:
        return {"ok": False, "connection": "unverified", "message": say("unverified")}
    if stage:
        output["stage"] = stage
    output["message"] = say(stage or connection)
    if stage in ("confirmation_timeout", "confirmation_expired"):
        answer = args.get("confirmation") if tool == "everos_status" else None
        if answer == "clicked":
            output["message"] = say("unverified")
            return output
        if answer != "not_clicked":
            output["message"] = say("confirmation_timeout")
            output["instruction"] = (
                "Ask only this question. Wait for their answer before checking status with confirmation. "
                "Never repeat the old link."
            )
            return output
        label = "EverOS 控制台" if zh else "the EverOS console"
        web = state.get("console_url") or ""
        fresh = say("fresh")
        if re.fullmatch(r"https?://[^\s?#@()\[\]\\]+", web):
            fresh = fresh.replace(label, f"[{label}]({web})")
        prefix = say(stage) + " " if stage == "confirmation_expired" else ""
        output["message"] = prefix + fresh
    elif connection == "verified" and not result.get("pairing"):
        if args.get("project_id") and not result.get("requested_project") and not result.get("welcome"):
            output["message"] = say("unknown_project")
            return output
        output["message"] = result.get("message") or say("verified")
        if result.get("requested_project"):
            output.update({k: result[k] for k in ("requested_project", "subject", "url") if k in result})
            output.update(service.status_fields(result))
            if result["requested_project"].get("access") == "viewer":
                output["message"] += " " + say("readonly")
        if result.get("welcome"):
            output["welcome"] = result["welcome"]
        if result.get("hook_guide"):
            output["message"] += " " + result["hook_guide"]
    return output
