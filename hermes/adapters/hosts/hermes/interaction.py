"""Accept only a live, user-controlled host decision for the current session."""

from __future__ import annotations

import time
from typing import TYPE_CHECKING

from ....core.tools.access import project_activity_allowed
from ....ports.interaction import Choice
from ....ports.memory import ControlBlockedError

if TYPE_CHECKING:
    from .provider import NativeProvider


_UNSPECIFIED = object()


def active_conversation(
    provider: NativeProvider,
    sid: str,
    privacy_gen: int,
    *,
    expected_project: object = _UNSPECIFIED,
    require_upload: bool = True,
) -> bool:
    """Only a live primary conversation can consume a user choice or a one-time offer."""
    if not sid or len(sid) > 512 or sid in ("hermes-session", "unknown", "default"):
        return False
    try:
        state = provider._controls(sid).read()
    except (ControlBlockedError, OSError, ValueError):
        return False
    with provider._lock:
        project = (
            state.get("project_id")
            or state.get("initial_project")
            or provider._project_by_session.get(sid)
        )
        allowed = (
            project_activity_allowed(state, primary=provider._primary)
            if require_upload
            else bool(
                provider._primary
                and not state.get("target_paused")
                and state["destination"] != "personal"
            )
        )
        gen_ok = (not require_upload) or state["privacy_gen"] == privacy_gen
        return (
            provider._session_id == sid
            and (expected_project is _UNSPECIFIED or project == expected_project)
            and gen_ok
            and allowed
        )


def recording_current(provider: NativeProvider, sid: str, privacy_gen: int) -> bool:
    try:
        from gateway.session_context import get_session_env

        return sid == get_session_env("HERMES_SESSION_ID") and active_conversation(
            provider, sid, privacy_gen, require_upload=False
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
        return "busy"
    try:
        try:
            from tools.approval_prompt import request_elicitation_consent
        except ImportError:
            return "unavailable"

        if not recording_current(provider, sid, privacy_gen):
            return "changed"
        deadline = time.monotonic() + 120
        choice = request_elicitation_consent(
            details, action, title=f"EverOS · {action}", timeout_seconds=120
        )
        if not recording_current(provider, sid, privacy_gen):
            return "changed"
        if time.monotonic() >= deadline or choice in ("timeout", "timed_out"):
            return "timed_out"
        if choice == "accept":
            return "accept"
        if choice in ("decline", "cancel"):
            return "cancel"
        if choice == "busy":
            return "busy"
        if choice in ("unavailable", "unsupported"):
            return "unavailable"
        return "unanswered"
    except TimeoutError:
        return "timed_out"
    except Exception:
        # No trustworthy answer. Never ask on a second surface after an
        # existing interactive attempt may already have reached the user.
        return "unanswered"
    finally:
        provider._recording_prompt.release()
