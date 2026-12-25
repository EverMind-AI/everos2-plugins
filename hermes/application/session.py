"""Verify the original target before opening, reading, or replacing an engine session."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

from ..core.connection.sessions import next_engine_session_id, session_id_for
from ..core.memory.rotation import next_attempt
from ..core.memory.scope import (
    memory_policy,
    recording_block,
    require_unbound_personal,
    valid_scope,
    verified_projects,
    writable,
)
from ..core.project.anchors import match_project_anchors
from ..core.project.destination import (
    embedded_session,
    initial_destination,
    may_recheck_original,
    same_checkout,
)
from ..ports.client import SHORT_TIMEOUT_S, EverosError
from ..ports.memory import (
    ControlBlockedError,
    HistoryClient,
    ResourceMissingError,
    SessionCloser,
    SessionConflictError,
    SessionGoneError,
    SessionReader,
    SessionStore,
)
from ..ports.session import ConversationOrigin
from .guarded_client import GuardedClient
from .local_links import digests, local_project


def _binding(
    client: SessionReader,
    esid: str,
    *,
    timeout: float = SHORT_TIMEOUT_S,
) -> dict[str, Any] | None:
    try:
        session = client.get_session(esid, timeout=timeout)
    except (ResourceMissingError, SessionGoneError):
        return None
    if "project_id" not in session:
        raise ControlBlockedError(
            "the engine did not confirm this session's destination"
        )
    return session


def _match_anchors(
    client: GuardedClient,
    anchors: list[str],
    projects: list[dict[str, Any]],
    timeout: float,
) -> tuple[str | None, list[str] | None]:
    inline = match_project_anchors(anchors, projects)
    if inline is not None:
        return inline
    return client.match_anchors(anchors, {p["id"] for p in projects}, timeout)


def can_skip_open(
    state: dict[str, Any],
    esid: str,
    expected: str | None,
    *,
    mode: str | None,
    confirmed_server_session: dict[str, Any] | None,
) -> bool:
    """Skip steady-state open only when live identity confirms the pinned session."""
    return (
        confirmed_server_session is not None
        and esid == state["engine_id"]
        and confirmed_server_session.get("id") == esid
        and confirmed_server_session.get("project_id") == expected
        and "project_id" in state
        and state["project_id"] == expected
        and (
            state["destination"] != "personal"
            or state.get("personal_confirmed") is True
        )
        and (not mode or confirmed_server_session.get("mode") == mode)
    )


def resolve_destination(
    client: GuardedClient,
    host_session_id: str,
    state: dict[str, Any],
    origin: ConversationOrigin,
    *,
    local: Any = None,
    resolve_anchors: Callable[[str | None], list[str]],
    known: bool,
    expected: str | None,
    resumed: bool,
    offline_start: tuple[str, str | None] | None,
    timeout: float,
) -> tuple[str | None, str | None, bool, dict[str, Any] | None]:
    esid = state["engine_id"]
    if (
        state["destination"] == "auto"
        and "initial_project" not in state
        and state.get("recording_pause") == "unknown"
    ):
        return None, "unknown", False, None
    known, expected = initial_destination(state, known, expected)
    need_anchors = (not known) or may_recheck_original(state, known, expected)
    identity = client.me(
        timeout=timeout,
        assistant_scope=True,
        anchors=need_anchors,
        session_id=esid,
    )
    projects = verified_projects(identity)
    raw_scope = identity.get("assistant_scope")
    scope = (
        raw_scope if valid_scope(raw_scope) else client.assistant_scope(timeout=timeout)
    )
    has_embedded, embedded = embedded_session(identity, esid)
    if not known:
        # Check the original destination before touching the current checkout.
        # An existing session remains usable even if its local folder has moved.
        existing: dict[str, Any] | None
        if has_embedded:
            existing = embedded
        else:
            try:
                existing = client.get_session(esid, timeout=timeout)
            except ResourceMissingError:
                existing = None
        if existing is None:
            cwd = origin.cwd()
            prior = resumed or "privacy_parent" in state
            if not prior and offline_start != (host_session_id, cwd):
                prior = origin.has_prior_turn()
            if prior:
                client.require_confirmed_target(None)
                raise ControlBlockedError("Session changed. Retry this turn.") from None
            anchors = resolve_anchors(cwd)
            expected, hashes = _match_anchors(client, anchors, projects, timeout)
            if local:
                try:
                    linked = local_project(
                        local, client.url, identity, anchors, expected
                    )
                except (ValueError, OSError) as error:
                    raise ControlBlockedError("Unverified local project.") from error
                if linked and not expected:
                    if (
                        client.location_check(
                            anchor_hashes=digests(anchors), timeout=timeout
                        )
                        is not None
                    ):
                        raise ControlBlockedError("Location restricted or unverified.")
                    expected, hashes = linked, None
        else:
            expected, hashes = existing["project_id"], None
        expected = client.pin_destination(expected, recording_hashes=hashes)
        state = client.capture_state(host_session_id)
    hashes = state.get("recording_hashes")
    if may_recheck_original(state, known, expected):
        anchors = resolve_anchors(origin.cwd())
        if not same_checkout(anchors, hashes):
            raise ControlBlockedError(
                "Return to the original checkout or start a new conversation."
            )
        matched: str | None
        if has_embedded and embedded is not None:
            matched = embedded["project_id"]
        elif has_embedded:
            matched, _ = _match_anchors(client, anchors, projects, timeout)
        else:
            matched, _ = client.resolve_automatic_project(
                esid, anchors, {p["id"] for p in projects}, timeout
            )
        if matched:
            if recording_block(scope, projects, matched):
                raise ControlBlockedError("The project is not writable.")
            client.confirm_original_project(matched, hashes)
            expected = matched
            state = client.capture_state(host_session_id)
    policy = memory_policy(scope, projects, expected)
    reason = policy["reason"]
    confirmed_server_session = (
        embedded
        if (
            has_embedded
            and embedded is not None
            and embedded.get("id") == esid
            and embedded.get("project_id") == expected
        )
        else None
    )
    if state["destination"] == "auto":
        if state.get("recording_pause") in ("paused", "unknown"):
            reason = state["recording_pause"]
        elif expected is None and "recording_hashes" in state:
            confirmed_personal = (
                "project_id" in state
                and state["project_id"] is None
                and not state.get("recording_pause")
                and confirmed_server_session is not None
                and confirmed_server_session.get("project_id") is None
            )
            if not confirmed_personal:
                reason = client.recording_check(timeout=timeout) or reason
    allow_readonly_recall = bool(
        expected is not None
        and reason == "read_only"
        and policy["can_recall"]
        and not policy["can_capture"]
        and not state.get("recording_pause")
    )
    return expected, reason, allow_readonly_recall, confirmed_server_session


def open_or_resume(
    client: GuardedClient,
    host_session_id: str,
    esid: str,
    expected: str | None,
    *,
    mode: str | None,
    timeout: float,
    deadline_monotonic: float | None,
) -> tuple[str, str | None, bool]:
    base = session_id_for(host_session_id)
    project_id: str | None = None
    attempt_num = next_attempt(base, esid)
    ever_rotated = False
    for _probe in range(16):
        if deadline_monotonic is not None:
            rem = deadline_monotonic - time.monotonic()
            if rem <= 0:
                raise TimeoutError("session open deadline exceeded")
            call_timeout = max(0.25, min(timeout, rem))
        else:
            call_timeout = timeout
        try:
            opened = client.open_session(
                session_id=esid,
                anchors=None,
                project_id=expected,
                mode=mode,
                timeout=call_timeout,
            )
            project_id = opened.get("project_id")
            break
        except EverosError as err:
            if isinstance(err, SessionConflictError):
                if mode:
                    try:
                        opened = client.open_session(
                            session_id=esid,
                            anchors=None,
                            project_id=expected,
                            timeout=call_timeout,
                        )
                        project_id = opened.get("project_id")
                        break
                    except SessionConflictError:
                        pass
                existing = client.get_session(esid, timeout=call_timeout)
                client.confirm_existing(esid, expected, existing)
                project_id = existing["project_id"]
                break
            if isinstance(err, SessionGoneError) and attempt_num <= 17:
                client.require_confirmed_target(expected)
                esid = next_engine_session_id(base, attempt_num)
                attempt_num += 1
                ever_rotated = True
                continue
            raise
    else:
        raise SessionGoneError("Session replacement probes exhausted")

    if expected != project_id:
        raise EverosError("Session destination changed")
    return esid, project_id, ever_rotated


def set_personal(client: HistoryClient, controls: SessionStore) -> bool:
    """Set personal mode only after verifying the original conversation and account."""
    with controls.network():
        before = controls.read()
        if controls.current_connection() != controls.connection:
            raise ControlBlockedError("Connection changed.")
        identity = client.me(timeout=SHORT_TIMEOUT_S)
        verified_projects(
            identity, subject=controls.subject, space_id=controls.space_id
        )
        existing = _binding(client, before["engine_id"])
        require_unbound_personal(before, existing, identity["subject"]["id"])
        if (
            before.get("recording_hashes")
            and client.recording_check(
                anchor_hashes=before["recording_hashes"], timeout=SHORT_TIMEOUT_S
            )
            is not None
        ):
            raise ControlBlockedError("Cannot verify the original checkout.")
        with controls.locked() as state:
            if state != before or controls.current_connection() != controls.connection:
                raise ControlBlockedError(
                    "Session changed before setting personal mode."
                )
            state["destination"] = "personal"
            state["project_id"] = None
            state["personal_confirmed"] = existing is not None
            state["privacy_gen"] += 1
            controls.save(state)
            return state["upload"]


def seal_after_off(
    client: SessionCloser | None, controls: SessionStore, generation: int
) -> bool:
    """Drain earlier requests. Never open a new session or hold state while waiting."""
    with controls.network():
        before = controls.read()
        if before["privacy_gen"] != generation or before["upload"]:
            return False
        if (
            client is None
            or before.get("target_paused")
            or before.get("off_sealed")
            or controls.current_connection() != controls.connection
        ):
            return True

        identity = client.me(timeout=SHORT_TIMEOUT_S)
        projects = verified_projects(
            identity, subject=controls.subject, space_id=controls.space_id
        )
        esid = before["engine_id"]
        existing = _binding(client, esid)
        if existing is not None and (existing.get("last_seq", 0) > 0 or before["sent"]):
            project = existing["project_id"]
            known, original = initial_destination(before, False, None)
            if (
                existing.get("id") != esid
                or existing.get("subject_id", identity["subject"]["id"])
                != identity["subject"]["id"]
                or known
                and original != project
                or "project_id" in before
                and before["project_id"] != project
                or project is not None
                and not any(p["id"] == project and writable(p) for p in projects)
            ):
                raise ControlBlockedError(
                    "Cannot confirm the original session to close."
                )
            if (
                controls.read() != before
                or controls.current_connection() != controls.connection
            ):
                return False
            client.add_messages(
                session_id=esid,
                messages=[],
                project_id=project,
                end_of_session=True,
            )
        with controls.locked() as state:
            if state != before or controls.current_connection() != controls.connection:
                return False
            state["off_sealed"] = True
            controls.save(state)
            return True
