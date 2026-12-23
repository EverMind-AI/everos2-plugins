"""Map a refused redemption to the existing recovery options without sending another invite."""

from __future__ import annotations

from ..core.connection.identity import valid_subject_id
from ..ports.client import ClientConfig, EverosError
from ..ports.onboarding import (
    Onboarding,
    Reply,
)
from ..ports.service import Record
from .pairing import run_begin_login


def run_rejected_invitation(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    *,
    target_url: str,
    invite: str | None,
    e: dict[str, str],
    preview: Record,
    reply: Reply,
) -> Record:
    if preview:
        return {
            "ok": False,
            "message": "Could not verify the original request. Check its status without resubmitting.",
        }
    if reply.reason == "other_identity":
        return {
            "ok": False,
            "_choose_identity": True,
            "message": ports.host.other_identity(target_url),
        }
    if reply.reason == "key_limit":
        return {
            "ok": False,
            "message": ports.host.hints["key_limit"],
        }
    if reply.reason == "check_identity":
        return {
            "ok": False,
            "_choose_identity": True,
            "message": (
                "EverOS: the saved connection is unavailable or belongs to another "
                "identity or service. Your original connection was kept. "
                + ports.host.hints["add_here"]
            ),
        }
    if reply.reason == "invalid_device_code":
        return {
            "ok": False,
            "message": "EverOS: this code is no longer valid. Your saved connection was not changed.",
        }
    if reply.reason == "pending_approval":
        return {
            "ok": False,
            "message": ports.host.hints["pending"],
        }
    if invite and reply.reason == "login":
        return run_begin_login(ports, target_url, invite, cfg, e)
    if reply.reason == "check_existing" and cfg.key and cfg.url == target_url:
        # A subject-less legacy profile can explain the rejection, but
        # cannot prove that this particular invitation was accepted.
        try:
            current = ports.service.client(target_url, cfg.key).identity()
            who = current.get("subject", {}).get("id")
        except (EverosError, AttributeError, TypeError):
            who = None
        if (
            valid_subject_id(who)
            and (not cfg.subject or who == cfg.subject)
            and (not cfg.space_id or current.get("space_id") == cfg.space_id)
        ):
            return {
                "ok": False,
                "message": "EverOS: this identity is still connected, but the code was not accepted. Check project access or request a fresh code.",
            }
    if reply.reason == "unavailable":
        return {
            "ok": False,
            "message": "Invitation unavailable. Already joined in a browser? Open Settings → Assistant connections there and request a personal connection code. Otherwise request a new invitation.",
        }
    return {
        "ok": False,
        "message": f"EverOS: invite refused by {target_url}: {reply.message}.",
    }
