"""Exercise native decisions with other capabilities and the real local receipt storage."""

from __future__ import annotations

import json
import os
from dataclasses import replace
from pathlib import Path

import pytest

from hermes import EverosMemoryProvider
from hermes.adapters.hosts.hermes.assembly import native
from hermes.adapters.hosts.hermes.interaction import active_conversation
from hermes.adapters.hosts.hermes.workflows import (
    cancel_pairing,
    pairing_status,
    resume_pairing,
)
from hermes.adapters.services import registry
from hermes.adapters.services.identity import verify_connection
from hermes.adapters.services.mcp import tool_reply
from hermes.application.approvals import (
    run_claim_application,
    run_resume_applications,
)
from hermes.application.join import run_redeem_invite
from hermes.application.recording import run_choose_recording
from hermes.core.onboarding.applications import (
    approved_target,
    changed_application,
)
from hermes.core.onboarding.decisions import recording_choice
from hermes.infra import applications, config
from hermes.infra.pairing import pair_path
from hermes.ports.client import ClientConfig

API = "https://service.invalid"
WEB = "https://login.invalid"
OTHER = "https://other.invalid"
SCOPE = {"project_modes": {}, "outside_projects": False}


@pytest.fixture
def empty(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ClientConfig:
    for name in tuple(os.environ):
        if name.startswith("EVEROS_"):
            monkeypatch.delenv(name)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("EVEROS_CLOUD_URL", API)
    monkeypatch.setenv("EVEROS_CLOUD_WEB_URL", WEB)
    return config.inspect_client_config()


@pytest.fixture
def member(empty: ClientConfig) -> ClientConfig:
    empty.client_config.parent.mkdir(parents=True, exist_ok=True)
    empty.client_config.write_text(
        json.dumps({"url": API, "key": "test-credential", "subject": "person"})
    )
    return config.load_client_config()


def unexpected(*args, **kwargs):
    pytest.fail("This operation must be unreachable.")


@pytest.mark.parametrize("kind", ["cloud", "sign-in", "invitation"])
def test_registered_browser_has_its_own_target_and_host(
    empty: ClientConfig, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    """Switching passes normalized input and target separately to the review worker."""
    web = "https://third-login.invalid"
    service = replace(
        registry.DIRECT, browser_login=True, login_web=web, claims_path="/local-claims"
    )
    monkeypatch.setattr(registry, "REGISTERED", ((OTHER, service),))
    started = []
    host = replace(
        native.host,
        name="alternate",
        launch=lambda _file, state, _independent, _env: started.append(state["server"]),
        login_prompt=lambda url, _: url,
    )
    ports = replace(native, host=host)
    raw = web if kind != "invitation" else web + "/join/" + "Z" * 26
    endpoints = ports.service.request_endpoints(dict(os.environ), raw, None, None)
    assert endpoints == (OTHER, web)
    code = kind if kind != "invitation" else "Z" * 26
    result = run_redeem_invite(ports, raw_code=code, url=OTHER, review=True)
    assert started == [OTHER]
    assert result["data"]["submitted"] is False
    assert result["data"]["target_verified"] is False
    assert "#pair=alternate." in result["message"]
    assert result["message"].startswith(web + "/join/")
    if kind != "invitation":
        assert result["message"].startswith(web + "/join/assistant")
    assert not empty.client_config.exists()


def test_inspection_reads_legacy_state_without_migration(empty: ClientConfig) -> None:
    legacy = empty.client_config.parent / "assistants/hermes/client.json"
    legacy.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps({"url": OTHER, "key": "original", "subject": "member"})
    legacy.write_text(raw)
    assert config.inspect_client_config().client_config == legacy
    ports = replace(
        native, host=replace(native.host, launch=unexpected, review=unexpected)
    )
    result = run_redeem_invite(
        ports, raw_code="not-an-invitation", action="inspect", review=True
    )
    assert result["ok"] is False
    assert legacy.read_text() == raw
    assert list(legacy.parent.iterdir()) == [legacy]
    assert not empty.client_config.exists()


@pytest.mark.parametrize(
    "overrides",
    [
        {"EVEROS_PROFILE": "other"},
        {"EVEROS_URL": OTHER, "EVEROS_KEY": "standalone"},
    ],
)
def test_temporary_target_never_discards_original_progress(empty, overrides):
    empty.client_config.parent.mkdir(parents=True, exist_ok=True)
    empty.client_config.write_text(
        json.dumps(
            {
                "current": "first",
                "profiles": {
                    "first": {"url": API, "key": "first", "subject": "member"},
                    "other": {"url": OTHER, "key": "second", "subject": "another"},
                },
                "assistants": {"hermes": "first"},
            }
        )
    )
    cfg = config.load_client_config()
    assert cfg.url == API
    applications.keep(
        cfg,
        {"server": API, "context": "a" * 64, "subject_id": "member", "request_id": "r"},
    )
    before = applications.file_for(cfg).read_bytes()
    ports = replace(
        native,
        service=replace(
            native.service, credential_status=unexpected, check_progress=unexpected
        ),
    )
    run_resume_applications(ports, "session_start", env={**os.environ, **overrides})
    assert applications.file_for(cfg).read_bytes() == before
    assert config.inspect_client_config().url == API


@pytest.mark.parametrize("broken", ["permissions", "malformed", "symlink"])
def test_unreadable_pair_never_starts_or_overwrites_verification(
    empty: ClientConfig, broken: str
) -> None:
    file = pair_path(empty)
    file.parent.mkdir(parents=True, exist_ok=True)
    if broken == "permissions":
        if os.name == "nt":
            pytest.skip("POSIX permission bits")
        file.write_text('{"verifier":"old"}')
        file.chmod(0o644)
    elif broken == "symlink":
        file.symlink_to(empty.client_config)
    else:
        file.write_text("{")
        file.chmod(0o600)
    original = file.lstat()
    ports = replace(
        native, host=replace(native.host, launch=unexpected, review=unexpected)
    )
    assert pairing_status(empty)["connection"] == "unverified"
    status = json.loads(EverosMemoryProvider().handle_tool_call("everos_status", {}))
    assert status["connection"] == "unverified"
    resume_pairing()
    for code in ("connections", "cloud"):
        result = run_redeem_invite(ports, raw_code=code, review=True, offer_switch=True)
        assert not result["ok"]
    cancel_pairing()
    assert file.lstat().st_ino == original.st_ino
    assert not empty.client_config.exists()


@pytest.mark.parametrize("trigger", ["session_start", "status", "project_use"])
def test_changed_browser_origin_retains_request_without_sending(
    member: ClientConfig, trigger: str
) -> None:
    row = {
        "server": API,
        "web": WEB,
        "context": "1" * 64,
        "subject_id": member.subject,
        "project_id": "P",
        "verifier": "private",
        "request_id": "original",
    }
    applications.keep(member, row)
    before = applications.file_for(member).read_bytes()
    ports = replace(native, service=replace(native.service, claim=unexpected))
    result = run_resume_applications(
        ports,
        trigger,
        project_id="P",
        env={**os.environ, "EVEROS_CLOUD_WEB_URL": OTHER},
    )
    assert result[0]["status"] == "needs_confirmation"
    assert applications.file_for(member).read_bytes() == before
    assert "private" not in str(result)
    assert not run_resume_applications(ports, "message")
    assert not run_resume_applications(ports, "project_use", project_id="Q")


def test_matching_receipt_never_sends_a_different_services_key(
    member: ClientConfig,
) -> None:
    ports = replace(native, service=replace(native.service, claim=unexpected))
    outcome = run_claim_application(
        ports,
        replace(member, url=OTHER),
        {"server": API, "web": WEB},
        lambda: True,
        dict(os.environ),
    )
    assert outcome["status"] == "needs_confirmation"


@pytest.mark.parametrize(
    ("update", "action"),
    [
        ({}, "verify"),
        ({"subject_id": "other"}, "remove"),
        ({"server": OTHER}, "remove"),
        ({"subject_id": None}, "hold"),
        ({"space_id": "unconfirmed"}, "hold"),
        ({"candidate": "previous"}, "hold"),
        ({"received": {"status": "joined"}}, "hold"),
    ],
)
def test_only_confirmed_same_identity_can_resume_after_rotation(member, update, action):
    row = {"server": API, "subject_id": "person", **update}
    assert changed_application(member, row) == action


@pytest.mark.parametrize("flag", [1, 0, "yes", "false", None])
def test_non_boolean_reuse_never_authorizes_a_grant(flag):
    data = {"subject_id": "member", "key_reused": flag}
    assert not approved_target({}, data, sent_auth=bool(flag))
    assert not verify_connection(
        unexpected, API, data, "sample", device=False, cloud=False, timeout=1
    )


@pytest.mark.parametrize(
    ("choice", "current", "action", "reason"),
    [
        (None, True, "ASK_USER", "account_setting"),
        ("unavailable", True, "BLOCK", "unsupported"),
        ("accept", False, "BLOCK", "changed"),
        ("cancel", True, "BLOCK", "cancelled"),
        ("changed", True, "BLOCK", "changed"),
        ("accept", True, "COMMIT", "confirmed"),
    ],
)
def test_recording_requires_a_current_choice(choice, current, action, reason):
    step = recording_choice("outside_projects", SCOPE, choice=choice, current=current)
    assert (step.action, step.reason) == (action, reason)
    assert step.update == ({"outside_projects": True} if action == "COMMIT" else {})
    assert recording_choice("writable_projects", SCOPE).action == "BLOCK"
    assert recording_choice("outside_projects", {}).action == "BLOCK"


def test_session_switch_during_scope_recheck_cancels_write(member):
    calls = []

    class Reader:
        def identity(self):
            calls.append("identity")
            return {"subject": {"id": "person"}}

    def scope(_):
        calls.append("scope")
        return dict(SCOPE)

    service = replace(
        native.service,
        client=lambda *_: Reader(),
        read_scope=scope,
        change_scope=unexpected,
    )
    result = run_choose_recording(
        replace(native, service=service),
        member,
        {"setting": "outside_projects"},
        lambda *_: "accept",
        active=lambda: len(calls) < 4,
    )
    assert calls == ["identity", "scope", "identity", "scope"]
    assert result["status"] == "changed"


def test_fallback_session_cannot_consume_welcome(empty):
    provider = EverosMemoryProvider()
    assert not active_conversation(provider, "hermes-session", 0)
    assert not active_conversation(provider, "someone-else", 0)


@pytest.mark.parametrize(
    "response",
    [
        None,
        {},
        {"result": None},
        {"result": {}},
        {"result": {"content": "wrong"}},
        {"result": {"content": [], "isError": "false"}},
        {"result": {"content": []}, "id": True},
        {"result": {"content": []}, "id": 2},
        {"result": {"content": []}, "jsonrpc": "2.0"},
        {"result": {"content": [{"text": "do-not-echo"}]}},
        {"error": {"message": "do-not-echo"}},
    ],
)
def test_ambiguous_tool_reply_is_never_success_or_a_credential_echo(response):
    result = tool_reply(200, response, 1, "do-not-echo")
    assert result["ok"] is False
    assert "do-not-echo" not in str(result)


def test_tools_allow_legacy_and_current_envelopes():
    payload = {"result": {"content": [{"type": "text", "text": "answer"}]}}
    for envelope in (payload, {**payload, "id": 1, "jsonrpc": "2.0"}):
        assert tool_reply(200, envelope, 1, "do-not-echo") == {
            "ok": True,
            "text": "answer",
        }


def test_duplicate_invite_cannot_replace_pending_request_on_rekey(member):
    invitation = "Z" * 26
    record = {
        "server": API,
        "subject_id": member.subject,
        "context": native.local.digest(invitation),
        "request_id": "original",
    }
    applications.keep(replace(member, key="prior"), record)
    before = applications.file_for(member).read_bytes()
    ports = replace(
        native,
        service=replace(
            native.service, credential_status=unexpected, exchange=unexpected
        ),
    )
    result = run_redeem_invite(ports, raw_code=invitation, review=True)
    assert result["pending"] and result["data"] == {
        "server": API,
        "status": "needs_confirmation",
    }
    assert applications.file_for(member).read_bytes() == before


def test_confirmation_is_bound_to_original_account_at_same_address(member):
    from hermes.adapters.hosts.hermes.join_review import Review

    other = config.inspect_client_config(independent=True)
    request = {
        "code": "pending",
        "target": OTHER,
        "invitation": "unused",
        "switching": member.url,
        "source_baseline": applications.baseline(member),
        "endpoints": native.service.login_endpoints(os.environ, OTHER),
        "independent": True,
        "baseline": applications.baseline(other),
    }
    review = Review(request)
    applications.save(review.file, {"review": review.challenge})
    assert review.active()
    initial = member.client_config.read_bytes()
    member.client_config.write_text(
        json.dumps({"url": API, "key": "second", "subject": "other"})
    )
    assert not review.active()
    member.client_config.write_bytes(initial)
    assert not review.active()
    assert review.switch() == {"status": "failed"}


def test_pre_revision_service_keeps_positional_order_and_detects_changed_settings(
    member,
):
    from dataclasses import fields

    from hermes.application.interaction import service_revision
    from hermes.ports.onboarding import ServiceAdapter

    values = [
        getattr(native.service, f.name)
        for f in fields(ServiceAdapter)
        if f.name != "review_revision"
    ]
    legacy = ServiceAdapter(*values)
    assert legacy == replace(native.service, review_revision=None)
    old = replace(native, service=legacy)
    env = dict(os.environ)
    snapshot = service_revision(old, env, OTHER)
    assert snapshot != service_revision(
        old, {**env, "EVEROS_CLOUD_WEB_URL": "https://changed.invalid"}, OTHER
    )


def test_switch_rechecks_service_selection_before_and_after_worker_start(
    member, monkeypatch
):
    from hermes.adapters.hosts.hermes.join_review import Review

    other = config.inspect_client_config(independent=True)
    request = {
        "code": "pending",
        "target": OTHER,
        "invitation": "unused",
        "switching": member.url,
        "source_baseline": applications.baseline(member),
        "endpoints": native.service.login_endpoints(os.environ, OTHER),
        "revision": native.service.review_revision(os.environ, OTHER),
        "independent": True,
        "baseline": applications.baseline(other),
    }
    review = Review(request)
    applications.save(review.file, {"review": review.challenge})
    assert review.active()
    monkeypatch.setenv("EVEROS_CLOUD_WEB_URL", "https://changed.invalid")
    # The original invite URL did not change. The trusted selection did.
    assert native.service.login_endpoints(os.environ, OTHER) == request["endpoints"]
    with pytest.raises(ValueError, match="Service changed"):
        Review(request)
    assert not review.active()
    monkeypatch.setenv("EVEROS_CLOUD_WEB_URL", WEB)
    assert review.switch() == {"status": "failed"}


def test_conflicting_membership_never_proves_access():
    from hermes.core.project.access import project_access

    project = {"id": "A", "access": "admin"}
    other = {**project, "access": "viewer"}
    assert project_access({"projects": [project]}, "A") == "admin"
    assert project_access({"projects": [project, other]}, "A") is None
    assert project_access({"projects": [other, project]}, "A") is None
    assert project_access({"management": True, "projects": [project]}, "A") is None


def test_missing_anchors_stop_mcp_before_the_request(monkeypatch):
    from hermes.adapters.services import memory

    def unavailable(_):
        raise ValueError("No verified Git origin")

    monkeypatch.setattr(memory, "resolve_anchors", unavailable)
    monkeypatch.setattr(memory, "_http_json", unexpected)
    response = memory.Everos2Client(API, "selected").call_mcp_tool(
        "board", {}, cwd="/local"
    )
    assert not response["ok"] and "project" in response["text"]


def test_service_and_host_bits_can_change_independently(empty, monkeypatch):
    from hermes.adapters.services.browser import login_service

    deployment = replace(
        registry.DIRECT, browser_login=True, login_web="https://signin.invalid"
    )
    monkeypatch.setattr(registry, "REGISTERED", ((OTHER, deployment),))
    assert login_service(OTHER, WEB, dict(os.environ)) is None
    assert login_service(OTHER, deployment.login_web, dict(os.environ)) == deployment
    monkeypatch.setattr(
        registry, "REGISTERED", ((OTHER, deployment), (OTHER, deployment))
    )
    assert login_service(OTHER, deployment.login_web, dict(os.environ)) is None


@pytest.mark.parametrize(
    ("route", "deleted"),
    [
        ("/sessions", True),
        ("/sessions/s", True),
        ("/sessions/s/messages?from_seq=1", True),
        ("/memories/add", True),
        ("/me", False),
        ("/me/assistant-scope", False),
        ("/sessions-other", False),
        ("/memories/search", False),
    ],
)
def test_only_session_endpoints_report_deleted_history(route, deleted, monkeypatch):
    from hermes.adapters.services import memory
    from hermes.ports.client import EverosError
    from hermes.ports.memory import SessionGoneError

    monkeypatch.setattr(memory, "_http_json", lambda *_, **__: (410, {}))
    with pytest.raises(EverosError) as error:
        memory.Everos2Client(API, "selected")._api("GET", route)
    assert isinstance(error.value, SessionGoneError) is deleted
    assert error.value.status == 410


@pytest.mark.parametrize("answer", [False, 1, True])
def test_legacy_project_review_can_veto_and_cannot_approve_a_changed_project(
    member, answer
):
    from hermes.ports.onboarding import Preview

    seen = []
    previews = []
    before = member.client_config.read_bytes()

    def preview(*args, **kwargs):
        # The second read deliberately returns a different ID under the same label.
        previews.append("first" if not previews else "different")
        return Preview(
            "verified",
            {"subject": {"id": member.subject, "name": "River"}},
            {
                "project_id": previews[-1],
                "project_name": "EverAlgo",
                "require_approval": False,
            },
        )

    def choose(*args):
        seen.append(args)
        return answer

    ports = replace(native, service=replace(native.service, preview=preview))
    result = run_redeem_invite(
        ports,
        raw_code="evr-inv-" + "z" * 40,
        url=member.url,
        review=True,
        confirm_project=choose,
        env={"HOME": os.environ["HOME"]},
    )
    assert seen == [(member.url, "River", "EverAlgo", False)], (result, previews)
    assert previews == (["first", "different"] if answer is True else ["first"])
    assert result["ok"] is False
    assert member.client_config.read_bytes() == before


def test_recheck_coalesces_without_the_shared_join_lock(member: ClientConfig) -> None:
    """The old result must not replace a newer receipt or bind a credential."""
    from hermes.adapters.services.browser import Claim

    row = {
        "server": API,
        "context": "b" * 64,
        "project_id": "P",
        "web": WEB,
        "verifier": "private",
        "request_id": "old",
        "subject_id": member.subject,
    }
    applications.keep(member, row)
    calls = []

    def receive(*args, **kwargs):
        calls.append(1)
        assert not Path(
            str(member.global_file or member.client_config) + ".join-lock"
        ).exists()
        if len(calls) == 1:
            run_resume_applications(ports, "status")
            applications.keep(member, {**row, "request_id": "replacement"})
        return Claim("rejected")

    ports = replace(native, service=replace(native.service, claim=receive))
    results = run_resume_applications(ports, "status")
    assert len(calls) == 1
    assert not any(x["status"] in ("rejected", "joined") for x in results)
    assert applications.read(member)[0]["request_id"] == "replacement"


def test_expired_check_does_not_overwrite_a_new_identity(member: ClientConfig) -> None:
    from hermes.adapters.services.browser import Claim

    row = {
        "server": API,
        "context": "c" * 64,
        "project_id": "P",
        "web": WEB,
        "verifier": "private",
        "request_id": "before",
        "subject_id": member.subject,
        "check_until": 1,
    }
    applications.keep(member, row)
    before = applications.read(member)[0]
    calls = []

    def receive(*args, **kwargs):
        calls.append(1)
        member.client_config.write_text(
            json.dumps({"url": OTHER, "key": "new", "subject": "new-person"})
        )
        return Claim("rejected")

    ports = replace(native, service=replace(native.service, claim=receive))
    results = run_resume_applications(ports, "status")
    assert calls == [1]
    assert results[0]["status"] == "needs_confirmation"
    retained = applications.read(member)[0]
    assert retained["baseline"] == before["baseline"]
    assert "check_until" not in retained
    assert json.loads(member.client_config.read_text())["key"] == "new"


def test_onboarding_view_keeps_loaded_evidence_without_diagnostics(empty: ClientConfig) -> None:
    provider = EverosMemoryProvider()
    args = {"view": "onboarding", "language": "zh"}
    status = json.loads(provider.handle_tool_call("everos_status", args))
    assert status["connection"] == "not_configured"
    assert status["automation"]["loaded_version"]
    assert "capture" not in status and "next" not in status
    assert "capture" in json.loads(provider.handle_tool_call("everos_status", {}))
    assert not json.loads(provider.handle_tool_call("everos_join", {"code": "connect", "view": "bad"}))["ok"]
    assert not empty.client_config.exists()
