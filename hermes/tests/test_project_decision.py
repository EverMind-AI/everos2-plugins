"""A turn must keep its original destination when Hermes compresses or resumes."""

from dataclasses import replace
from pathlib import Path

import pytest

from hermes import _has_earlier_turn
from hermes.client import ClientConfig, Everos2Client, recording_pause
from hermes.connection_policy import recording_block
from hermes.connection_summary import recording_notice
from hermes.controls import (
    ControlBlockedError,
    GuardedClient,
    SessionControls,
)


@pytest.mark.parametrize("first", [None, "website"])
def test_initial_destination_survives_resume_and_compression(
    tmp_path: Path, first
) -> None:
    cfg = ClientConfig(
        "http://localhost", "test", None, "local", tmp_path / "client.json"
    )
    api = Everos2Client(cfg.url, cfg.key)
    controls = SessionControls(cfg, "first")
    assert GuardedClient(api, controls, 0).pin_destination(first) == first
    resumed = SessionControls(cfg, "first")
    assert GuardedClient(api, resumed, 0).pin_destination("mobile") == first
    child = SessionControls(cfg, "second")
    child.inherit(resumed)
    assert GuardedClient(api, child, 1).pin_destination("mobile") == first
    state = child.read()
    state["initial_project"] = "  "
    child.save(state)
    with pytest.raises(ControlBlockedError):
        child.read()


@pytest.mark.parametrize("first", [None, "website"])
def test_legacy_confirmed_destination_survives_compression(
    tmp_path: Path, first: str | None
) -> None:
    cfg = ClientConfig(
        "http://localhost", "test", None, "local", tmp_path / "client.json"
    )
    parent = SessionControls(cfg, "old")
    with parent.locked() as state:
        state["project_id"] = first
        parent.save(state)
    child = SessionControls(cfg, "compressed")
    child.inherit(parent)
    assert child.read()["initial_project"] == first
    assert child.read()["rebaseline"] is True
    api = GuardedClient(Everos2Client(cfg.url, cfg.key), child, 1)
    assert api.pin_destination("other") == first
    api.require_confirmed_target(first)


def test_legacy_unconfirmed_turn_is_not_personal_after_restart(tmp_path: Path) -> None:
    cfg = ClientConfig(
        "http://localhost", "test", None, "local", tmp_path / "client.json"
    )
    controls = SessionControls(cfg, "old")
    assert "initial_project" not in controls.read()
    api = GuardedClient(Everos2Client(cfg.url, cfg.key), controls, 0)
    with pytest.raises(ControlBlockedError):
        api.require_confirmed_target(None)
    resumed = SessionControls(cfg, "old").read()
    assert resumed["recording_pause"] == "unknown"
    assert "initial_project" not in resumed and "project_id" not in resumed


def test_host_history_distinguishes_prefetch_from_completed_turn() -> None:
    user = {"role": "user"}
    turn = [user, {"role": "assistant"}]
    assert not _has_earlier_turn([user], before_reply=True)
    assert _has_earlier_turn(turn, before_reply=True)
    assert not _has_earlier_turn(turn)
    assert _has_earlier_turn([*turn, user])


def test_denied_turn_cannot_be_replayed_after_restart_or_compression(
    tmp_path: Path,
) -> None:
    cfg = ClientConfig(
        "http://localhost", "test", None, "local", tmp_path / "client.json"
    )
    parent = SessionControls(cfg, "old")
    api = GuardedClient(Everos2Client(cfg.url, cfg.key), parent, 0)
    api.pin_destination("website")
    api.skip_blocked_history()
    resumed = SessionControls(cfg, "old")
    assert resumed.read()["rebaseline"] is True
    child = SessionControls(cfg, "compressed")
    child.inherit(resumed)
    assert child.read()["initial_project"] == "website"
    assert child.read()["rebaseline"] is True


def test_writable_projects_and_outside_consent_are_independent() -> None:
    projects = [
        {"id": "website", "access": "member"},
        {"id": "mobile", "access": "admin"},
    ]
    scope: dict[str, object] = {
        "outside_projects": False,
        "project_modes": {"mobile": "off"},
    }
    assert recording_block(scope, projects, "mobile") == "project_off"
    assert recording_block(scope, projects, "website") is None
    scope["project_modes"] = {"mobile": "readonly"}
    assert recording_block(scope, projects, "mobile") == "read_only"
    scope["project_modes"] = {}
    for pid in ("website", "mobile"):
        assert recording_block(scope, projects, pid) is None
    assert recording_block(scope, projects, None) == "outside"
    scope["outside_projects"] = True
    assert recording_block(scope, projects, None) is None
    projects[1]["access"] = "viewer"
    assert recording_block(scope, projects, "mobile") == "read_only"
    assert recording_block(scope, projects, "removed") == "read_only"


@pytest.mark.parametrize(
    "reason", ["paused", "unknown", "upgrade", "unverified", "pending_approval"]
)
def test_automatic_pause_survives_restart_and_compression(
    tmp_path: Path, reason: str
) -> None:
    cfg = ClientConfig(
        "http://localhost", "test", None, "local", tmp_path / "client.json"
    )
    controls = SessionControls(cfg, "original")
    api = Everos2Client(cfg.url, cfg.key)
    hashes = None if reason in ("paused", "unknown") else ["0" * 64, "a" * 64]
    GuardedClient(api, controls, 0).pin_destination(None, recording_hashes=hashes)
    with controls.locked() as state:
        state["recording_pause"] = reason
        controls.save(state)
    resumed = SessionControls(cfg, "original")
    assert GuardedClient(api, resumed, 0).pin_destination("other-project") is None
    child = SessionControls(cfg, "compressed")
    child.inherit(resumed)
    restored = child.read()
    assert restored["recording_pause"] == reason
    assert restored.get("recording_hashes") == hashes
    assert "paused" in recording_notice(reason, zh=False)
    assert "暂停" in recording_notice(reason, zh=True)
    if reason == "upgrade":
        assert "Upgrade the EverOS service" in recording_notice(reason, zh=False)
        assert "升级 EverOS 服务" in recording_notice(reason, zh=True)


@pytest.mark.parametrize(
    "invalid", [[], ["0" * 64] * 3, ["A" * 64], ["a" * 63], ["path=/private"], [1]]
)
def test_invalid_original_anchor_state_cannot_be_sent_or_ignored(
    tmp_path: Path, invalid: list[object]
) -> None:
    cfg = ClientConfig(
        "http://localhost", "test", None, "local", tmp_path / "client.json"
    )
    controls = SessionControls(cfg, "original")
    with controls.locked() as state:
        state["initial_project"] = None
        state["recording_hashes"] = invalid
        controls.save(state)
    with pytest.raises(ControlBlockedError):
        controls.read()


def test_personal_fallback_requires_an_explicit_boolean_false() -> None:
    assert recording_pause({"pause": False}) is None
    assert recording_pause({"pause": True}) == "paused"
    assert (
        recording_pause({"pause": True, "pending_approval": True}) == "pending_approval"
    )
    assert recording_pause({"pause": False, "pending_approval": True}) == "unverified"
    for malformed in (
        None,
        False,
        {},
        {"pause": None},
        {"pause": 0},
        {"pause": "false"},
        {"pause": False, "error": "unavailable"},
    ):
        assert recording_pause(malformed) == "unverified"


@pytest.mark.parametrize("target", [None, "website"])
def test_newly_pinned_anchors_are_not_proof_for_a_deleted_session(
    tmp_path: Path, target: str | None
) -> None:
    cfg = ClientConfig(
        "http://localhost", "test", None, "local", tmp_path / "client.json"
    )
    controls = SessionControls(cfg, "deleted")
    client = GuardedClient(Everos2Client(cfg.url, cfg.key), controls, 0)
    client.pin_destination(target)
    with pytest.raises(ControlBlockedError):
        client.require_confirmed_target(target)
    assert SessionControls(cfg, "deleted").read()["recording_pause"] == "unknown"


@pytest.mark.parametrize(
    "switch", [{"space_id": "other"}, {"subject": "bob"}, {"url": "http://localhost:8"}]
)
def test_key_rotation_preserves_a_bound_conversation_but_a_switch_pauses_it(
    tmp_path: Path, switch: dict[str, str]
) -> None:
    cfg = ClientConfig(
        "http://localhost",
        "first",
        "alice",
        "local",
        tmp_path / "client.json",
        space_id="original",
    )
    controls = SessionControls(cfg, "bound")
    pinned = GuardedClient(Everos2Client(cfg.url, cfg.key), controls, 0)
    assert pinned.pin_destination("website") == "website"
    rotated = replace(cfg, key="second")
    latest = SessionControls(rotated, "bound")
    assert latest.read()["privacy_gen"] == 0
    assert not latest.read().get("target_paused")
    other = replace(rotated, **switch)
    changed = SessionControls(other, "bound")
    blocked = changed.read()
    assert blocked["target_paused"] and blocked["initial_project"] == "website"
    assert blocked["privacy_gen"] == 1
    new_client = GuardedClient(Everos2Client(other.url, other.key), changed, 1)
    with pytest.raises(ControlBlockedError):
        new_client.capture_state("bound")
    restored = latest.read()
    assert not restored.get("target_paused")
    assert restored["initial_project"] == "website" and restored["privacy_gen"] == 2
    assert restored["connection_since"] > 0 and restored["rebaseline"]
    assert restored["await_next"]
    with pytest.raises(ControlBlockedError):
        pinned.capture_state("bound")
