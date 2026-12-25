"""Verify local tool decisions independently of any model, service or installation."""

from __future__ import annotations

import json
import os
from copy import deepcopy
from pathlib import Path

import pytest

from hermes import EverosMemoryProvider
from hermes.adapters.hosts.hermes import tools
from hermes.adapters.services.memory import Everos2Client
from hermes.core.tools.access import (
    decide_tool_access,
    project_activity_allowed,
    same_tool_context,
)
from hermes.core.tools.routing import (
    may_repair,
    repair_field,
    retry_denial,
)


@pytest.mark.parametrize(
    ("changes", "tool", "args", "reason"),
    [
        ({"upload": False}, "everos_status", {}, "allowed"),
        ({"upload": False}, "everos_join", {"code": "connections"}, "allowed"),
        ({"upload": False}, "board", {}, "allowed"),
        ({"target_paused": True}, "everos_status", {}, "local_status"),
        ({"target_paused": True}, "everos_join", {"code": "connect"}, "target_paused"),
        ({"target_paused": True}, "everos_join", {"code": "connections"}, "allowed"),
        ({"target_paused": True}, "read", {"project_id": "B"}, "target_paused"),
        ({"destination": "personal"}, "board", {"project_id": "B"}, "personal_only"),
        (
            {"destination": "personal"},
            "everos_join",
            {"code": "connections"},
            "personal_only",
        ),
    ],
)
def test_local_access_precedes_network_activity(
    changes: dict, tool: str, args: dict, reason: str
) -> None:
    state = {"destination": "auto", "upload": True, **changes}
    result = decide_tool_access(tool, args, state, own_session="s")
    assert result.reason == reason
    assert result.allowed == (reason in ("allowed", "local_status"))
    assert not project_activity_allowed(state, primary=True)


@pytest.mark.parametrize(
    "tool",
    [
        "everos_join",
        "everos_recording_settings",
        "everos_session_project",
        "everos_project_init",
        "everos_connector",
    ],
)
def test_model_arguments_cannot_grant_primary_session_access(tool: str) -> None:
    state = {"destination": "auto", "upload": True}
    result = decide_tool_access(
        tool, {"primary": True}, state, own_session="s", primary=False
    )
    assert not result.allowed and result.reason == "primary_required"
    assert not project_activity_allowed(state, primary=False)


def test_assignment_needs_a_trusted_current_session() -> None:
    result = decide_tool_access(
        "everos_session_project",
        {"project_id": "A", "session": "from-model"},
        {"destination": "auto", "upload": True},
        own_session="",
        has_session=False,
    )
    assert not result.allowed and result.reason == "primary_required"


def test_join_decision_never_carries_a_credential() -> None:
    state = {"destination": "auto", "upload": True}
    call = decide_tool_access(
        "everos_join", {"code": "not-for-the-log"}, state, own_session="s"
    )
    assert call.allowed and call.arguments == {}


def test_upload_flag_does_not_gate_explicit_tool_access() -> None:
    call = decide_tool_access("board", {}, {"destination": "auto"}, own_session="s")
    assert call.allowed and call.reason == "allowed"
    personal = decide_tool_access(
        "board", {}, {"destination": "personal", "upload": False}, own_session="s"
    )
    assert not personal.allowed and personal.reason == "personal_only"


def test_personal_reads_can_only_name_a_confirmed_session() -> None:
    state = {"destination": "personal", "upload": True}
    args = {"filters": {"and": [{"session_id": {"eq": "s"}}]}}
    assert not decide_tool_access("memory_search", args, state, own_session="s").allowed
    state["personal_confirmed"] = True
    result = decide_tool_access("memory_search", args, state, own_session="s")
    assert result.allowed and result.omit_workspace
    assert result.arguments == {**args, "caller_session_id": "s"}
    assert not decide_tool_access(
        "memory_search", args, state, own_session="other"
    ).allowed


@pytest.mark.parametrize(
    "tool", ["read", "navigation", "board", "current", "memory_search"]
)
def test_requested_cross_project_read_omits_local_context(tool: str) -> None:
    state = {
        "destination": "auto",
        "initial_project": "A",
        "upload": True,
        "recording_pause": "paused",
    }
    original = deepcopy(state)
    result = decide_tool_access(
        tool, {"project_id": "B"}, state, own_session="s", opened=True
    )
    assert result.allowed and result.omit_workspace
    assert result.bound_project == "A" and result.arguments == {"project_id": "B"}
    assert repair_field(tool, result, "s") is None
    assert state == original
    assert project_activity_allowed(state, primary=True)


@pytest.mark.parametrize(
    ("tool", "args"),
    [
        ("task", {"project_id": "B"}),
        ("push", {"project_id": "B"}),
        ("board", {"project_id": "B", "session": "s"}),
        ("current", {"project_id": "A", "session": "foreign"}),
        ("memory_search", {"project_id": "B", "caller_session_id": "s"}),
    ],
)
def test_project_writes_and_contextual_reads_stay_pinned(tool: str, args: dict) -> None:
    state = {"destination": "project", "project_id": "A", "upload": True}
    result = decide_tool_access(tool, args, state, own_session="s")
    assert not result.allowed and result.reason == "target_mismatch"
    assert repair_field(tool, result, "s") is None


def test_retry_requires_an_unchanged_writable_context() -> None:
    state = {
        "destination": "auto",
        "upload": True,
        "initial_project": "A",
        "privacy_gen": 2,
    }
    call = decide_tool_access(
        "memory_search", {"project_id": "current"}, state, own_session="s"
    )
    assert call.arguments == {"project_id": "A", "caller_session_id": "s"}
    assert repair_field("memory_search", call, "s") == "caller_session_id"
    assert repair_field("memory_search", call, "other") is None
    assert may_repair(state, 2)
    for change in (
        {"target_paused": True},
        {"upload": False},
        {"destination": "personal"},
        {"privacy_gen": 3},
    ):
        assert not may_repair({**state, **change}, 2)
    assert retry_denial(call.bound_project, "current", "B")


def test_session_context_survives_only_a_same_person_key_rotation() -> None:
    before = {
        "destination": "auto",
        "upload": True,
        "identity": "first",
        "engine_id": "s",
        "privacy_gen": 2,
        "connection": "first-key",
    }
    rotated = {**before, "connection": "second-key"}
    assert same_tool_context(before, rotated)
    # Recording switches (`upload` / `privacy_gen`) alone do not change tool scope.
    assert same_tool_context(before, {**rotated, "upload": False, "privacy_gen": 4})
    for change in (
        {"destination": "personal"},
        {"personal_confirmed": True},
        {"identity": "second"},
        {"engine_id": "other"},
        {"project_id": None},
        {"initial_project": "A"},
        {"target_paused": True},
    ):
        assert not same_tool_context(before, {**rotated, **change})
    assert same_tool_context(
        {**before, "target_paused": True},
        {**rotated, "target_paused": True},
        allow_target_paused=True,
    )
    assert not same_tool_context(
        {**before, "personal_confirmed": True},
        {**rotated, "personal_confirmed": False},
    )
    # Legacy profile with unknown identity must require the exact same connection.
    legacy = {**before, "identity": None}
    assert same_tool_context(legacy, dict(legacy))
    assert not same_tool_context(legacy, {**legacy, "connection": "other-service"})
    assert not same_tool_context(legacy, {**legacy, "identity": "bob"})


@pytest.fixture
def provider(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> EverosMemoryProvider:
    for name in os.environ.copy():
        if name.startswith(("EVEROS_", "HERMES_", "XDG_")):
            monkeypatch.delenv(name)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("EVEROS_URL", "https://example.invalid")
    monkeypatch.setenv("EVEROS_KEY", "unit-test-only")
    instance = EverosMemoryProvider()
    instance._session_id = "s"
    return instance


def test_blocked_write_does_not_probe_pending_project(
    provider: EverosMemoryProvider, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unexpected(*args: object, **kwargs: object) -> None:
        pytest.fail(
            "A denied request must not reach the workspace, application or client"
        )

    controls = provider._controls("s")
    with controls.locked() as state:
        state["initial_project"] = "A"
        controls.save(state)
    before = controls.read()
    monkeypatch.setattr(provider, "_resolve_cwd", unexpected)
    monkeypatch.setattr(provider, "_client_with_gen", unexpected)
    monkeypatch.setattr(tools, "resume_applications", unexpected)
    result = json.loads(provider.handle_tool_call("everos_push", {"project_id": "B"}))
    assert not result["ok"] and "differs" in result["message"]
    assert controls.read() == before


def test_privacy_change_during_approval_check_cancels_tool(
    provider: EverosMemoryProvider, monkeypatch: pytest.MonkeyPatch
) -> None:
    controls = provider._controls("s")

    def change_privacy(trigger: str, *, project_id: str) -> list[dict]:
        assert trigger == "project_use" and project_id == "B"
        with controls.locked() as state:
            state["destination"] = "personal"
            state["privacy_gen"] += 1
            controls.save(state)
        return []

    def unexpected(*args: object, **kwargs: object) -> None:
        pytest.fail("A fresh client must not send a tool approved before the change")

    monkeypatch.setattr(tools, "resume_applications", change_privacy)
    monkeypatch.setattr(Everos2Client, "call_mcp_tool", unexpected)
    result = json.loads(provider.handle_tool_call("everos_board", {"project_id": "B"}))
    assert not result["ok"] and "privacy" in result["message"]
    assert controls.read()["destination"] == "personal"


def test_target_paused_allows_connections_picker_through_join_tool(
    provider: EverosMemoryProvider, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dataclasses import replace

    from hermes import client as hermes_client
    from hermes.adapters.hosts.hermes import join_tool as join_mod
    from hermes.controls import SessionControls

    # Create a real target-switch pause by saving a bound session under a previous key.
    cfg = hermes_client.load_client_config()
    prev = SessionControls(replace(cfg, key="previous-key"), "s")
    with prev.locked() as state:
        state["initial_project"] = "A"
        prev.save(state)
    assert provider._controls("s").read().get("target_paused") is True
    seen: list[str] = []

    def fake_redeem(**kwargs: object) -> dict[str, object]:
        seen.append(str(kwargs.get("raw_code")))
        return {"ok": True, "message": "picker opened"}

    monkeypatch.setattr(join_mod, "redeem_invite", fake_redeem)
    ok_res = json.loads(
        provider.handle_tool_call("everos_join", {"code": "connections"})
    )
    assert ok_res["ok"] is True, ok_res
    assert seen == ["connections"]
    denied = json.loads(provider.handle_tool_call("everos_join", {"code": "connect"}))
    assert denied["ok"] is False
    assert seen == ["connections"]


def test_restore_session_db_failure_locks_to_personal_and_blocks_team_tools(
    tmp_path: Path,
) -> None:
    from hermes.adapters.hosts.hermes.assembly import native
    from hermes.application.controls import (
        restore_session,
        update_controls,
    )
    from hermes.ports.client import ClientConfig

    cfg = ClientConfig(None, None, None, "default", tmp_path / "client.json")

    def locked_db():
        raise OSError("database is locked")

    controls = restore_session(native.local, cfg, "child-1", locked_db)
    state = controls.read()
    assert state["upload"] is False
    assert state["destination"] == "personal"
    assert state.get("initial_project") is None
    assert "project_id" not in state
    assert state.get("await_next") is True
    denied_push = decide_tool_access("push", {"project_id": "A"}, state, own_session="s")
    assert not denied_push.allowed and denied_push.reason == "personal_only"
    denied_search = decide_tool_access(
        "memory_search", {"query": "q", "project_id": "A"}, state, own_session="s"
    )
    assert not denied_search.allowed and denied_search.reason == "personal_only"

    # Turning upload back on still keeps the session locked in personal mode (team tools remain blocked).
    update_controls(controls, "on")
    after_on = controls.read()
    assert after_on["destination"] == "personal"
    assert (
        decide_tool_access("push", {"project_id": "A"}, after_on, own_session="s").reason
        == "personal_only"
    )

    # Inheriting from a corrupt/unreadable parent state file likewise locks to personal + upload=False.
    bad_parent = native.local.sessions(cfg, "corrupt-parent")
    bad_parent.path.parent.mkdir(parents=True, exist_ok=True)
    bad_parent.path.write_text("{broken-json", encoding="utf-8")
    child_corrupt = native.local.sessions(cfg, "child-corrupt")
    child_corrupt.inherit(bad_parent)
    cstate = child_corrupt.read()
    assert cstate["upload"] is False
    assert cstate["destination"] == "personal"
    assert cstate.get("initial_project") is None
    assert (
        decide_tool_access("push", {"project_id": "A"}, cstate, own_session="s").reason
        == "personal_only"
    )
