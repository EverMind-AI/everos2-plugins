"""Decision and receipt checks only. No provider, browser or service startup."""

from pathlib import Path

import pytest

from hermes import (
    _observed_capture,
    _recording_evidence,
    pending_join,
    service,
)
from hermes.adapters.hosts.hermes.join_prompts import login_prompt
from hermes.client import ClientConfig


def test_private_confirmation_has_one_link_and_no_tool_directions() -> None:
    url = "https://example.invalid/confirm"
    text = login_prompt(url, "1234abcd")
    assert text.count(url) == 1
    assert "1234 ABCD" in text
    assert "everos_join" not in text
    assert "Confirm connection" in text


@pytest.mark.parametrize(
    ("status", "phrase"),
    [
        ("awaiting_confirmation", "EverOS"),
        ("pending_approval", "等待管理员审批"),
        ("rejected", "未获批准"),
        ("revoked", "已撤销"),
        ("unverified", "稍后查看进度"),
    ],
)
def test_original_request_progress_is_not_a_new_login(status: str, phrase: str) -> None:
    event = {"status": status, "key": "sensitive"}
    explanation = pending_join.notice([event, event, {"status": "joined"}], zh=True)
    assert explanation.count(phrase) == 1
    assert "sensitive" not in explanation
    assert pending_join.notice([{"status": "joined"}], zh=False) == ""


@pytest.mark.parametrize(
    ("change", "existing", "expected"),
    [
        ({}, False, True),
        ({"status": "pending_approval"}, False, False),
        ({"status": "awaiting_confirmation"}, False, False),
        ({"project_id": None}, False, False),
        ({"space_id": ""}, False, False),
        ({"kind": "team_link"}, False, False),
        ({"key": None}, False, False),
        ({}, True, False),
        ({"key_reused": True}, True, False),
        ({"key_reused": True, "key": None}, True, True),
        ({"key_reused": "false", "key": None}, True, False),
        ({"switched": True}, True, True),
    ],
)
def test_grant_must_represent_the_original_project_and_key_choice(
    change: dict, existing: bool, expected: bool
) -> None:
    data = {
        "status": "joined",
        "kind": "device",
        "project_id": "P",
        "space_id": "S",
        "subject_id": "me",
        "key": "new",
        **change,
    }
    assert (
        service.matches_grant(
            data, project=True, existing_key=existing, rejected=False, pinned=False
        )
        is expected
    )
    if data.get("switched"):
        assert not service.matches_grant(
            data, project=True, existing_key=existing, rejected=False, pinned=True
        )
    if data.get("project_id"):
        assert not service.matches_grant(
            data, project=False, existing_key=existing, rejected=False, pinned=False
        )


def test_project_progress_lookup_does_not_consume_an_introduction(
    tmp_path: Path,
) -> None:
    cfg = ClientConfig(
        "http://localhost", "local", "me", "test", tmp_path / "client.json"
    )
    event = {"server": cfg.url, "subject_id": cfg.subject, "project_id": "P"}
    identity = {"projects": [{"id": "P", "access": "member"}]}
    row = {**event, "context": "0" * 64, "proof": "private"}
    pending_join.keep(cfg, row, remove=True, completed=event)
    marker = pending_join.file_for(cfg).read_text()
    assert "private" not in marker
    assert pending_join.introductions(cfg, event, identity) == ["P"]
    assert pending_join.introductions(cfg, event, {"projects": []}) == []
    assert not pending_join.introductions(
        cfg, {**event, "subject_id": "other"}, identity
    )
    assert not pending_join.introductions(cfg, {**event, "space_id": "other"}, identity)
    assert pending_join.file_for(cfg).read_text() == marker
    assert pending_join.claim_introduction(cfg, event)
    assert pending_join.introductions(cfg, event, identity) == []
    assert not pending_join.claim_introduction(cfg, event)


def test_only_a_server_acknowledgement_in_this_session_proves_capture() -> None:
    assert _observed_capture({"session_id": "S", "last_seq": 1, "deferred": True}, "S")
    for response in (
        {},
        {"accepted": 0},
        {"ok": True},
        {"session_id": "other", "last_seq": 1},
        {"session_id": "S", "last_seq": 0},
        {"session_id": "S", "last_seq": True},
    ):
        assert not _observed_capture(response, "S")


@pytest.mark.parametrize(
    ("projects", "scope", "expected"),
    [
        (
            [],
            {"outside_projects": True, "project_modes": {}},
            {"capture": "paused", "recall": "paused"},
        ),
        (
            [{"id": "P", "access": "viewer"}],
            {"outside_projects": True, "project_modes": {}},
            {"capture": "paused", "recall": "observed_in_session"},
        ),
        (
            [{"id": "P", "access": "member"}],
            {"outside_projects": True, "project_modes": {"P": "readonly"}},
            {"capture": "paused", "recall": "observed_in_session"},
        ),
        (
            [{"id": "P", "access": "member"}],
            {"outside_projects": True, "project_modes": {"P": "off"}},
            {"capture": "paused", "recall": "paused"},
        ),
        (
            [{"id": "P", "access": "member"}],
            None,
            {"capture": "paused", "recall": "paused"},
        ),
    ],
)
def test_current_scope_overrides_earlier_success(
    projects: list[dict], scope: dict | None, expected: dict[str, str]
) -> None:
    state = {"destination": "auto", "initial_project": "P"}
    assert (
        _recording_evidence(state, scope, projects, "P", capture=True, recall=True)
        == expected
    )


def test_unknown_destination_is_not_a_personal_conversation() -> None:
    scope = {"outside_projects": False, "project_modes": {}}
    state = {"destination": "auto"}
    assert _recording_evidence(state, scope, [], None, capture=False, recall=False) == {
        "capture": "not_verified",
        "recall": "not_verified",
    }
    assert _recording_evidence(
        {**state, "initial_project": None}, scope, [], None, capture=False, recall=False
    ) == {"capture": "paused", "recall": "paused"}
