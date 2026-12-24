"""Execute the user's native session-control commands."""

from __future__ import annotations

from typing import TYPE_CHECKING

from ....application.commands import Result, run_session_command
from ....ports.client import ClientConfig
from ....ports.memory import ControlBlockedError, ProjectBoundError
from .assembly import native
from .connection_summary import _SWITCH_HINT, use_chinese
from .join_prompts import _PENDING_APPROVAL, _REJECTED_KEY, OWNER_HINT, onboarding
from .scope_tools import sync_choices

if TYPE_CHECKING:
    from .provider import NativeProvider


def run_command(
    provider: NativeProvider, name: str, raw_args: str, *, session_id: str = ""
) -> str:
    """Handle a host-dispatched user command; never exposed as a model tool."""
    if not session_id:
        return "EverOS: the host did not identify this session; no setting was changed."
    if not provider._primary and name not in ("off", "status"):
        return "EverOS: only primary user sessions can change connection, destination, or sync settings."
    if name == "profile":
        from .profiles import manage_profiles

        return manage_profiles(raw_args.strip(), session_id=session_id)
    if name not in ("sync", "web", "confirm") and raw_args.strip():
        return f"EverOS: /everos:{name} takes no arguments."
    cfg = (
        native.local.profiles.inspect_client_config()
        if (name in ("status", "off") or not provider._primary)
        else native.local.profiles.load_client_config()
    )
    if name == "sync" and raw_args.strip():
        target = raw_args.strip().strip('"').strip("'")
        if not target or (target.startswith("--") and target != "--personal"):
            return "EverOS: use /everos:sync [project name or id] or /everos:sync --personal."
        if target != "--personal":
            return sync_choices(cfg, target)
    try:
        parent_sid = provider._parent_session_id if not provider._primary else ""
        result = run_session_command(
            native,
            cfg,
            name,
            raw_args,
            primary=provider._primary,
            controls_for=lambda target: provider._controls(session_id, target),
            state_for=(
                (
                    lambda target: (
                        provider._inspect_controls(session_id, target)
                        or native.local.sessions(target, session_id).default()
                    )
                )
                if not provider._primary
                else None
            ),
            parent_state_for=(
                (lambda target: provider._inspect_controls(parent_sid, target))
                if parent_sid and parent_sid != session_id
                else None
            ),
            progress=provider._check_progress,
            status=lambda client, state, identity: provider._memory_status(
                session_id, cfg, client, state, identity
            )[1],
            sync=lambda client, controls: provider._sync_history(
                session_id, raw_args, cfg, client, controls
            ),
        )
        return _render(result, cfg)
    except ProjectBoundError as error:
        return f"EverOS: {error} Start a new session and run /everos:personal."
    except ControlBlockedError as error:
        return f"EverOS: {name} failed: {error}"
    except Exception:
        return f"EverOS: {name} failed. Check the connection and try again."


def _render(result: Result, cfg: ClientConfig) -> str:
    if result.action == "message":
        return result.message
    if result.action == "onboarding":
        return onboarding(cfg)
    if result.action == "verified":
        return result.message or (
            "已核实项目权限。" if use_chinese(cfg.lang) else "Project access verified."
        )
    if result.action in {"off", "seal_failed"}:
        note = (
            " Closing the previously uploaded session failed. Upload remains off."
            if result.action == "seal_failed"
            else ""
        )
        return (
            "EverOS: upload is off for this session. Automatic recall and saving are paused; explicit memory tools remain available within session scope. Already uploaded messages stay. /everos:on resumes from your next message."
            + note
        )
    if result.action.startswith("personal_"):
        note = {
            "personal_paused": "Automatic memory is paused.",
            "personal_enabled": "Personal memory is enabled for this connection.",
            "personal_restricted": "Automatic memory is paused. Allow memory outside projects in this connection's settings to use it here.",
            "personal_unverified": "Automatic memory could not be verified. Check your connection.",
        }[result.action]
        return f"EverOS: personal mode is active. {note} No history was backfilled. Project/team tools are disabled."
    return {
        "switch_required": _SWITCH_HINT,
        "already_on": "EverOS: upload is already on for this session.",
        "superseded": "EverOS: this off command was superseded by a newer session control command.",
        "on": "EverOS: upload is on from your next message. Messages from while it was off are not sent; /everos:sync explicitly uploads local history.",
        "web_missing": "Connect this agent to EverOS before signing in to the web console.",
        "web_blocked": "EverOS is off here. Confirm from another connected conversation.",
        "paused": "EverOS: upload is off for this session. Automatic recall and saving are paused; explicit memory tools remain available within session scope. /everos:on resumes from your next message.",
        "owner": OWNER_HINT,
        "mismatch": "EverOS: identity mismatch. Review your connection before continuing.",
        "pending_approval": _PENDING_APPROVAL,
        "rejected": _REJECTED_KEY,
        "unverified": "Unable to check EverOS. Check your network and service address.",
        "missing": "EverOS: not connected; connect before changing the destination or syncing.",
    }.get(result.action, "EverOS: unknown control command.")
