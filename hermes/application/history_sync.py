"""Verify a user-requested history snapshot before reading it and before upload."""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from ..core.history.authorization import history_destination
from ..core.history.reconciliation import message_aliases
from ..core.memory.capture import history_boundary
from ..core.memory.guard import permits_request
from ..core.memory.scope import valid_scope, verified_projects
from ..ports.client import SHORT_TIMEOUT_S
from ..ports.memory import (
    ControlBlockedError,
    HistoryClient,
    ResourceMissingError,
    SessionGoneError,
    SessionStore,
)
from .guarded_client import GuardedClient


@dataclass(frozen=True)
class SyncResult:
    session_id: str
    project_id: str | None
    eligible: int
    uploaded: int


def _unchanged(
    controls: SessionStore, state: dict[str, Any], generation: int, esid: str
) -> None:
    if (
        not permits_request(state, generation)
        or controls.connection != controls.current_connection()
        or state["engine_id"] != esid
    ):
        raise ControlBlockedError("History sync cancelled because the session changed.")


def _reconcile_history(
    client: GuardedClient,
    controls: SessionStore,
    generation: int,
    esid: str,
    mapped: list[dict[str, Any]],
) -> None:
    """Match pre-upgrade occurrence IDs once, using the original service rows."""
    with controls.locked() as state:
        _unchanged(controls, state, generation, esid)
        if state.get("history_reconciled"):
            return
    remote = []
    from_seq = 1
    while True:
        page = client.get_session_messages(esid, from_seq=from_seq)["turns"]
        remote.extend(page)
        if len(page) < 1000:
            break
        next_seq = page[-1]["seq"] + 1
        if next_seq <= from_seq or next_seq > 100_000:
            raise ControlBlockedError("The service returned an invalid history page.")
        from_seq = next_seq

    with controls.locked() as state:
        _unchanged(controls, state, generation, esid)
        state["aliases"] = message_aliases(mapped, remote, state.get("aliases", {}))
        for row in remote:
            state["sent"][row["message_id"]] = row["timestamp"]
            state["pending"].pop(row["message_id"], None)
        state["history_reconciled"] = True
        controls.save(state)


def _verify(
    client: HistoryClient,
    controls: SessionStore,
    state: dict[str, Any],
    personal: bool,
) -> tuple[str, str | None, str | None]:
    # An explicit sync can be requested while upload is off. Only these
    # read-only checks are allowed before enabling it.
    if controls.current_connection() != controls.connection or state.get(
        "target_paused"
    ):
        raise ControlBlockedError("Connection changed.")
    identity = client.me(timeout=SHORT_TIMEOUT_S, assistant_scope=True)
    projects = verified_projects(
        identity, subject=controls.subject, space_id=controls.space_id
    )
    subject = identity["subject"]["id"]
    raw_scope = identity.get("assistant_scope")
    scope = (
        raw_scope
        if valid_scope(raw_scope)
        else client.assistant_scope(timeout=SHORT_TIMEOUT_S)
    )
    try:
        existing = client.get_session(state["engine_id"], timeout=SHORT_TIMEOUT_S)
    except ResourceMissingError:
        existing = None
    project = history_destination(
        state, existing, scope, projects, personal=personal, subject=subject
    )
    if (
        project is None
        and state.get("recording_hashes")
        and client.recording_check(
            anchor_hashes=state["recording_hashes"], timeout=SHORT_TIMEOUT_S
        )
        is not None
    ):
        raise ControlBlockedError(
            "Cannot verify the original project for this history."
        )
    if controls.current_connection() != controls.connection or controls.read() != state:
        raise ControlBlockedError("Session changed while checking history.")
    return subject, identity.get("space_id"), project


def sync_history(
    client: HistoryClient,
    controls: SessionStore,
    *,
    sid: str,
    personal: bool,
    mode: str | None,
    batch_size: int,
    read_snapshot: Callable[[str, float], list[dict[str, Any]] | None],
) -> SyncResult | None:
    """Read once after authorization. Never ask the service to infer a new target."""
    if sid != controls.session_id or not sid.strip() or batch_size <= 0:
        raise ControlBlockedError("The current session was not identified.")
    before = controls.read()
    generation = before["privacy_gen"]
    try:
        with controls.network():
            target = _verify(client, controls, before, personal)
        esid = before["engine_id"]
        mapped = read_snapshot(esid, history_boundary(before, explicit=True))
        if mapped is None:
            return None
        _, _, project = target
        with controls.network():
            if _verify(client, controls, before, personal) != target:
                raise ControlBlockedError(
                    "The destination changed before history sync."
                )
            with controls.locked() as state:
                if (
                    state != before
                    or controls.current_connection() != controls.connection
                ):
                    raise ControlBlockedError("Session changed before history sync.")
                if personal:
                    state["destination"], state["project_id"] = "personal", None
                    state["personal_confirmed"] = False
                if state["destination"] == "auto":
                    state["initial_project"] = project
                state["upload"] = True
                state["privacy_gen"] += 1
                generation = state["privacy_gen"]
                controls.save(state)
        guarded = GuardedClient(client, controls, generation)
        guarded.open_session(session_id=esid, project_id=project, mode=mode)
        _reconcile_history(guarded, controls, generation, esid, mapped)
        reconciled = controls.read()
        previous = set(reconciled["sent"])
        for start in range(0, len(mapped), batch_size):
            with controls.network():
                current = controls.read()
                _unchanged(controls, current, generation, esid)
                if _verify(client, controls, current, personal) != target:
                    raise ControlBlockedError("History destination changed.")
            guarded.add_messages(
                session_id=esid,
                messages=mapped[start : start + batch_size],
                project_id=project,
            )
        with controls.locked() as current:
            _unchanged(controls, current, generation, esid)
            current.pop("resume_at", None)
            if not current.get("connection_since"):
                current.pop("await_next", None)
                current.pop("rebaseline", None)
            controls.save(current)
        uploaded = sum(
            reconciled.get("aliases", {}).get(row["message_id"], row["message_id"])
            not in previous
            for row in mapped
        )
        return SyncResult(esid, project, len(mapped), uploaded)

    except SessionGoneError:
        # Never rotate an explicit history upload. The replacement ID is
        # reserved for new turns. A newer privacy command always wins.
        with controls.locked() as state:
            if (
                controls.current_connection() == controls.connection
                and state["engine_id"] == before["engine_id"]
                and state["privacy_gen"] == generation
            ):
                state.update(
                    upload=before["upload"],
                    privacy_gen=generation + 1,
                    deleted_at=max(state.get("deleted_at", 0), time.time() * 1000),
                    rebaseline=True,
                    pending={},
                )
                controls.save(state)
        raise
