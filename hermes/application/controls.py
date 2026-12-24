"""Apply native session transitions through the configured store and service."""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from typing import Any, Literal

from ..core.memory.controls import private_resume, switch_notice, transition
from ..core.memory.guard import permits_request
from ..ports.client import ClientConfig
from ..ports.memory import ControlBlockedError, Record, SessionStore
from ..ports.onboarding import LocalStore, ServiceAdapter
from .guarded_client import GuardedClient


def guarded_client(
    service: ServiceAdapter, cfg: ClientConfig, controls: SessionStore, state: Record
) -> GuardedClient:
    if not cfg.connected or not permits_request(state, state["privacy_gen"]):
        raise ControlBlockedError("Session is not available.")
    return GuardedClient(
        service.client(cfg.url, cfg.key), controls, state["privacy_gen"]
    )


def tool_client(
    service: ServiceAdapter, cfg: ClientConfig, controls: SessionStore, state: Record
) -> GuardedClient:
    """Scope-fenced client for explicit tool calls independent of recording switches."""
    if not cfg.connected or state.get("target_paused"):
        raise ControlBlockedError("Session is not available.")
    return GuardedClient(
        service.client(cfg.url, cfg.key),
        controls,
        state["privacy_gen"],
        require_upload=False,
        expected_scope=dict(state),
    )


def subagent_read_client(
    service: ServiceAdapter, cfg: ClientConfig, state: Record
) -> Any:
    """Lockless read-only client for subagent queries without mutating disk state."""
    if not cfg.connected or state.get("target_paused"):
        raise ControlBlockedError("Session is not available.")
    return service.client(cfg.url, cfg.key)


def active_state(controls: SessionStore) -> Record | None:
    try:
        state = controls.read()
    except (ControlBlockedError, OSError):
        return None
    return state if permits_request(state, state["privacy_gen"]) else None


def update_controls(
    controls: SessionStore, action: Literal["on", "off", "confirm"]
) -> tuple[str, int]:
    with controls.locked(repair=action != "confirm") as state:
        result, updated = transition(state, action, time.time() * 1000)
        if updated is not state:
            controls.save(updated)
        return result, updated["privacy_gen"]


def claim_switch_notice(controls: SessionStore) -> bool:
    with controls.locked() as state:
        updated = switch_notice(state)
        if updated is None:
            return False
        controls.save(updated)
        return True


def inherit_session(
    local: LocalStore, cfg: ClientConfig, sid: str, parent: SessionStore
) -> None:
    local.sessions(cfg, sid).inherit(parent)


def restore_session(
    local: LocalStore,
    cfg: ClientConfig,
    sid: str,
    ancestors: Callable[[], Iterable[str]],
) -> SessionStore:
    controls = local.sessions(cfg, sid)
    if controls.has_snapshot():
        return controls
    try:
        for ancestor in ancestors():
            parent = local.sessions(cfg, ancestor)
            if parent.has_snapshot():
                controls.inherit(parent)
                break
    except Exception:
        # Another event may already have successfully restored this session.
        with controls.locked() as state:
            if not controls.has_snapshot():
                controls.save(private_resume(state))
    return controls
