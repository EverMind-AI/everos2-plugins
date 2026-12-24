"""Dispatch session operations without depending on a particular host or HTTP protocol."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, NamedTuple

from ..core.connection.identity import matches_client
from ..core.tools.access import effective_state, project_activity_allowed
from ..ports.client import ClientConfig, EverosError
from ..ports.memory import Record, SessionStore
from ..ports.onboarding import Onboarding
from .controls import guarded_client, update_controls
from .guarded_client import GuardedClient
from .pairing import run_pairing_status
from .session import seal_after_off, set_personal
from .verification import run_confirm_shared


class Result(NamedTuple):
    action: str
    message: str = ""


def run_session_command(
    ports: Onboarding,
    /,
    cfg: ClientConfig,
    name: str,
    args: str,
    *,
    primary: bool,
    controls_for: Callable[[ClientConfig], SessionStore],
    progress: Callable[[], list[Record]],
    status: Callable[[GuardedClient, Record, Record], str],
    sync: Callable[[Any, SessionStore], str],
    state_for: Callable[[ClientConfig], dict[str, Any]] | None = None,
    parent_state_for: Callable[[ClientConfig], dict[str, Any] | None] | None = None,
) -> Result:
    if not primary and name not in {"off", "status"}:
        return Result(
            "message",
            "EverOS: only primary user sessions can change connection, destination, or sync settings.",
        )
    if name == "confirm":

        def protect_history(target: ClientConfig) -> None:
            update_controls(controls_for(target), "confirm")

        return Result("message", run_confirm_shared(ports, cfg, args, protect_history))
    if name not in {"off", "on"} and (cfg.needs_approval or cfg.profile_error):
        return Result("onboarding")
    if not primary and name == "status" and state_for is not None:
        state = state_for(cfg)
        parent_state = parent_state_for(cfg) if parent_state_for else None
        effective = effective_state(state, parent_state, primary=False)
        if effective.get("target_paused"):
            return Result("switch_required")
        if not effective["upload"]:
            return Result("paused")
        return Result(
            "message",
            f"EverOS: destination={effective['destination']} (subagent session: automatic memory is skipped).",
        )
    controls = controls_for(cfg)
    if name in {"off", "on"}:
        action, generation = update_controls(controls, name)
        if action != "off":
            return Result(action)
        try:
            client = ports.service.client(cfg.url, cfg.key) if cfg.connected else None
            if not seal_after_off(client, controls, generation):
                return Result("superseded")
        except Exception:
            return Result("seal_failed")
        return Result("off")
    state = controls.read()
    parent_state = parent_state_for(cfg) if (not primary and parent_state_for) else None
    effective = effective_state(state, parent_state, primary=primary)
    if effective.get("target_paused"):
        return Result("switch_required")
    if name == "web":
        if not cfg.url or not cfg.key:
            return Result("web_missing")
        if args.strip() and not effective["upload"]:
            return Result("web_blocked")
        return Result(
            "message", ports.service.client(cfg.url, cfg.key).web_login(args.strip())
        )
    if name == "status":
        if not effective["upload"]:
            return Result("paused")
        if not primary:
            return Result(
                "message",
                f"EverOS: destination={effective['destination']} (subagent session: automatic memory is skipped).",
            )
        if project_activity_allowed(state, primary=primary):
            checks = progress()
            if checks:
                return Result(
                    "verified",
                    ports.host.notice(checks, zh=ports.host.language(cfg.lang)),
                )
        pair = run_pairing_status(ports, cfg)
        if not cfg.connected:
            return Result("message", pair["message"]) if pair else Result("onboarding")
        checked = guarded_client(ports.service, cfg, controls, state)
        try:
            identity = checked.me(assistant_scope=True)
            if identity.get("management"):
                return Result("owner")
            if not matches_client(identity, cfg):
                return Result("mismatch")
            message = status(checked, state, identity)
            return Result("message", message + (" " + pair["message"] if pair else ""))
        except EverosError as exc:
            return (
                Result("message", pair["message"])
                if pair
                else Result(ports.service.classify_failure(exc))
            )
    if not cfg.connected:
        return Result("missing")
    client = ports.service.client(cfg.url, cfg.key)
    if name == "personal":
        if not set_personal(client, controls):
            return Result("personal_paused")
        try:
            enabled = client.assistant_scope()["outside_projects"]
            return Result("personal_enabled" if enabled else "personal_restricted")
        except EverosError:
            return Result("personal_unverified")
    if name == "sync":
        return Result("message", sync(client, controls))
    return Result("unknown")
