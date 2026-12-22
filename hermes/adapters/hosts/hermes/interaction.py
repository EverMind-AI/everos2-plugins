"""Accept only a live, user-controlled host decision for the current session."""

from __future__ import annotations

import time
from typing import TYPE_CHECKING

from ....core.tools.access import project_activity_allowed
from ....ports.interaction import Choice
from ....ports.memory import ControlBlockedError

if TYPE_CHECKING:
    from .provider import NativeProvider


def active_conversation(provider: NativeProvider, sid: str, privacy_gen: int) -> bool:
    """Only a live primary conversation can consume a user choice or a one-time offer."""
    if not sid or sid in ("hermes-session", "unknown", "default"):
        return False
    try:
        state = provider._controls(sid).read()
    except (ControlBlockedError, OSError, ValueError):
        return False
    with provider._lock:
        return (
            provider._session_id == sid
            and state["privacy_gen"] == privacy_gen
            and project_activity_allowed(state, primary=provider._primary)
        )


def recording_current(provider: NativeProvider, sid: str, privacy_gen: int) -> bool:
    try:
        from gateway.session_context import get_session_env

        return sid == get_session_env("HERMES_SESSION_ID") and active_conversation(
            provider, sid, privacy_gen
        )
    except Exception:
        return False


def _confirm_recording(
    provider: NativeProvider,
    sid: str,
    privacy_gen: int,
    details: str,
    action: str,
) -> bool:
    """Legacy callers only accept a positive answer."""
    return recording_response(provider, sid, privacy_gen, details, action) == "accept"


def recording_response(
    provider: NativeProvider,
    sid: str,
    privacy_gen: int,
    details: str,
    action: str,
) -> Choice:
    """A tool argument can request a choice, never provide the answer."""
    if not provider._recording_prompt.acquire(blocking=False):
        return "unavailable"
    try:
        from tools.approval_prompt import request_elicitation_consent

        if not recording_current(provider, sid, privacy_gen):
            return "changed"
        deadline = time.monotonic() + 120
        choice = request_elicitation_consent(
            details, action, title=f"EverOS · {action}", timeout_seconds=120
        )
        if time.monotonic() >= deadline or not recording_current(
            provider, sid, privacy_gen
        ):
            return "changed"
        if choice == "accept":
            return "accept"
        if choice in ("decline", "cancel"):
            return "cancel"
        return "unavailable"
    except Exception:
        # Older hosts and unattended sessions cannot attest user consent.
        return "unavailable"
    finally:
        provider._recording_prompt.release()
