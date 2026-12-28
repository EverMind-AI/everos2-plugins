"""Check task-facing results against an isolated profile and the HTTP wire boundary."""

from __future__ import annotations

import base64
import io
import json
import os
import sys
import threading
from collections import Counter
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.request import OpenerDirector, Request

import pytest

from hermes import EverosMemoryProvider
from hermes.adapters.hosts.hermes import interaction
from hermes.adapters.hosts.hermes.assembly import native
from hermes.adapters.hosts.hermes.automation import automation_review
from hermes.application.approvals import held_request
from hermes.application.introduction import joined_context, run_welcome
from hermes.application.recording import run_choose_recording
from hermes.infra import applications, config

SERVER = "http://127.0.0.1:8901"
PROJECT = "alpha"
ACCOUNT = {"url": SERVER, "key": "test-auth-only", "subject": "me"}
ORIGIN = "invitation-conversation"
SCOPE = {"project_modes": {}, "outside_projects": False}
ME = {
    "subject": {"id": "me", "name": "Ada"},
    "projects": [{"id": PROJECT, "name": "Atlas", "access": "member"}],
}
INDEX = {
    "kind": "wiki_index",
    "project_id": PROJECT,
    "wiki_index": {
        "project_id": PROJECT,
        "landing": {"title": "Atlas", "body": "Build maps.", "internal": "hidden"},
        "pages": [],
    },
}
TASK = {
    "id": "T1",
    "project_id": PROJECT,
    "name": "Publish the atlas",
    "status": "in_progress",
    "updated_at": "2026-12-20T11:00:00Z",
    "body": "hidden",
}
BOARD = {"project_id": PROJECT, "tasks": {"items": [TASK]}}
Record = dict[str, Any]


class Response(io.BytesIO):
    def __init__(self, body: Record, status: int = 200):
        super().__init__(json.dumps(body).encode())
        self.status = status
        self.headers: dict[str, str] = {}


class Endpoint:
    def __init__(self) -> None:
        self.cfg = config.load_client_config()
        self.joined = joined_context(self.cfg, PROJECT)
        self.routes = {
            "/me": ME,
            "/projects/" + PROJECT: {"id": PROJECT, "anchors": []},
            "/me/join-requests": {"items": []},
            "/me/assistant-scope": SCOPE,
            f"/collab/projects/{PROJECT}/mcp": {"on": True},
            "/me/assistant-scope/prompt": {"offer": True},
            "/status": {"tracks": {}},
        }
        self.material: dict[str, Record | int] = {"read": INDEX, "board": BOARD}
        self.calls: list[str] = []
        self.user_read = False
        self.before_reply: Callable[[], None] | None = None

    def complete(self, **flags: Any) -> None:
        entry = {**self.joined, "context": "a" * 64, **flags}
        applications.keep(self.cfg, entry, remove=True, completed=self.joined)

    def request(self, req: Request, timeout: float) -> Response:
        assert req.get_header("Authorization") == "Bearer test-auth-only"
        if req.full_url != SERVER + "/mcp":
            path = req.full_url.removeprefix(SERVER + "/api/v3")
            self.calls.append(path)
            data = self.routes[path]
            post = path.endswith("/prompt") or path.startswith("/collab/invites/")
            assert req.get_method() == ("POST" if post else "GET")
            if path == "/collab/invites/redeem" and data["status"] == "joined":
                self.routes["/me"] = ME
            if path == "/collab/invites/status":
                assert json.loads(req.data or b"") == {"request_id": "original"}
            if path == "/me/join-requests":
                assert not req.data and 0 < timeout <= 4.5
                if self.before_reply:
                    self.before_reply()
                if isinstance(data, int):
                    return Response({"error": {"message": "hidden"}}, data)
            return Response({"data": data})
        rpc = json.loads(req.data or b"")
        assert rpc["method"] == "tools/call"
        assert req.get_header("X-everos-anchors") is None
        tool = rpc["params"]["name"]
        args = rpc["params"]["arguments"]
        assert (
            args
            == {
                "read": {"project_id": PROJECT, "ref": "wiki:index.md"},
                "board": {
                    "project_id": PROJECT,
                    "section": "tasks",
                    "view": "compact",
                    "sort": "updated_desc",
                    "limit": 2,
                },
            }[tool]
        )
        assert 0 < timeout <= (15.0 if self.user_read and tool == "read" else 4.5)
        self.calls.append(tool)
        if self.before_reply:
            self.before_reply()
        content = self.material[tool]
        if isinstance(content, int):
            return Response({"error": {"message": "hidden"}}, content)
        block = {"type": "text", "text": json.dumps(content)}
        return Response({"id": rpc["id"], "result": {"content": [block]}})

    def welcome(self, **kwargs: Any) -> Record:
        return run_welcome(
            native, self.cfg, self.joined, None, active=lambda: True, **kwargs
        )


@pytest.fixture
def endpoint(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Endpoint:
    for key in tuple(os.environ):
        if key.startswith("EVEROS_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "hermes"))
    path = tmp_path / ".config" / "everos2" / "client.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(ACCOUNT))
    edge = Endpoint()
    monkeypatch.setattr(
        OpenerDirector, "open", lambda _, req, **kwargs: edge.request(req, **kwargs)
    )
    return edge


@pytest.mark.parametrize(
    ("wire", "expected"),
    [
        ("rejected", "rejected"),
        ("pending", "pending_approval"),
        ("approved", "approved"),
    ],
)
def test_applicant_can_recheck_a_specific_project_after_restart(
    endpoint: Endpoint, wire: str, expected: str
) -> None:
    endpoint.routes["/me"] = {**ME, "projects": []}
    path = "/me/join-requests"
    endpoint.routes[path] = {
        "items": [
            {"project_id": "another", "status": "rejected"},
            {"project_id": PROJECT, "status": wire, "id": "private-receipt"},
            {"project_id": PROJECT, "status": "rejected"},
        ]
    }
    for _ in range(2):
        provider = EverosMemoryProvider()
        provider.initialize(ORIGIN)
        for intent in ("status", "continue"):
            result = json.loads(
                provider.handle_tool_call(
                    "everos_status", {"purpose": intent, "project_id": PROJECT}
                )
            )
            assert result["connection"] == "verified"
            assert result["applications"] == [
                {"project_id": PROJECT, "status": expected, "current_access": None}
            ]
            assert result["application_notice"]
            assert "private-receipt" not in json.dumps(result)
            assert not result.get("welcome") and not result.get("requested_project")
    assert endpoint.calls.count(path) == 4
    assert not {"read", "board", "/me/assistant-scope/prompt"}.intersection(
        endpoint.calls
    )
    assert not applications.read(endpoint.cfg)


@pytest.mark.parametrize(
    "payload",
    [
        404,
        503,
        {"items": "unexpected"},
        {"items": [{"project_id": "elsewhere", "status": "rejected"}]},
        {"items": [{"project_id": PROJECT, "status": "forbidden"}]},
        {
            "items": [
                {"project_id": PROJECT, "status": None},
                {"project_id": PROJECT, "status": "rejected"},
            ]
        },
    ],
)
def test_missing_or_malformed_receipts_do_not_imply_a_decision(
    endpoint: Endpoint, payload: Record | int
) -> None:
    endpoint.routes["/me"] = {**ME, "projects": []}
    endpoint.routes["/me/join-requests"] = payload
    provider = EverosMemoryProvider()
    provider.initialize(ORIGIN)
    result = json.loads(
        provider.handle_tool_call("everos_status", {"project_id": PROJECT})
    )
    assert "/me/join-requests" in endpoint.calls
    assert result["connection"] == "verified" and not result["applications"]
    assert not result.get("welcome") and not result.get("requested_project")


def test_unrelated_sessions_and_active_access_do_not_replay_old_rejections(
    endpoint: Endpoint,
) -> None:
    path = "/me/join-requests"
    endpoint.routes[path] = {"items": [{"project_id": PROJECT, "status": "rejected"}]}
    provider = EverosMemoryProvider()
    provider.initialize("different")
    for args in ({}, {"purpose": "continue"}, {"project_id": PROJECT}):
        result = json.loads(provider.handle_tool_call("everos_status", args))
        assert not result["applications"]
    assert path not in endpoint.calls


def test_progress_rechecks_are_bound_to_the_current_identity(
    endpoint: Endpoint,
) -> None:
    path = "/me/join-requests"
    endpoint.routes[path] = {"items": [{"project_id": "missing", "status": "rejected"}]}
    endpoint.before_reply = lambda: endpoint.cfg.client_config.write_text(
        json.dumps({**ACCOUNT, "subject": "different"})
    )
    provider = EverosMemoryProvider()
    provider.initialize(ORIGIN)
    result = json.loads(
        provider.handle_tool_call("everos_status", {"project_id": "missing"})
    )
    assert path in endpoint.calls
    assert not result.get("applications") and "rejected" not in json.dumps(result)


def test_unsupported_service_never_queries_another_protocol(
    endpoint: Endpoint, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_CLOUD_URL", SERVER)
    provider = EverosMemoryProvider()
    provider.initialize(ORIGIN)
    result = json.loads(
        provider.handle_tool_call("everos_status", {"project_id": "missing"})
    )
    assert "/me/join-requests" not in endpoint.calls
    assert not result.get("applications")


def test_first_relevant_reply_contains_real_evidence_only_once(
    endpoint: Endpoint,
) -> None:
    endpoint.complete()
    result = endpoint.welcome()
    assert result["source_status"] == "ready"
    assert result["sources"] == [
        {
            "kind": "wiki",
            "ref": "wiki:index.md",
            "title": "Atlas",
            "excerpt": "Build maps.",
        },
        {
            "kind": "task",
            "ref": "task:T1",
            "title": TASK["name"],
            "status": "in_progress",
            "updated_at": TASK["updated_at"],
        },
    ]
    assert "hidden" not in json.dumps(result)
    assert "history" in result and "personal_memory" not in result
    assert not endpoint.welcome()
    assert endpoint.calls.count("read") == endpoint.calls.count("board") == 1
    assert endpoint.calls.count("/me/assistant-scope/prompt") == 0


def test_transient_failure_does_not_repeat_optional_offers(endpoint: Endpoint) -> None:
    endpoint.complete()
    endpoint.material = {"read": 503, "board": 502}
    first = endpoint.welcome()
    assert first["source_status"] == "unavailable" and not first["sources"]
    assert first.get("history") and not first.get("personal_memory")
    assert applications.awaiting_introduction(endpoint.cfg, endpoint.joined)
    endpoint.material = {"read": INDEX, "board": BOARD}
    retry = endpoint.welcome()
    assert retry["source_status"] == "ready" and retry["sources"]
    assert not {"history", "personal_memory"}.intersection(retry)
    assert endpoint.calls.count("/me/assistant-scope/prompt") == 0
    assert not endpoint.welcome()


@pytest.mark.parametrize("status", [401, 403])
def test_explicit_denial_discards_all_project_material(
    endpoint: Endpoint, status: int
) -> None:
    endpoint.complete()
    endpoint.material["board"] = status
    result = endpoint.welcome()
    assert result["source_status"] == "denied" and not result["sources"]
    assert "Build maps" not in json.dumps(result)
    assert "history" not in result
    assert applications.awaiting_introduction(endpoint.cfg, endpoint.joined)


def test_tools_off_can_offer_history_once_and_preserve_later_intro(
    endpoint: Endpoint,
) -> None:
    endpoint.complete()
    switch = f"/collab/projects/{PROJECT}/mcp"
    endpoint.routes[switch] = {"on": False}
    endpoint.material = {"read": 403, "board": 403}
    disabled = endpoint.welcome()
    assert disabled["source_status"] == "tools_off" and not disabled["sources"]
    assert disabled.get("history") and "history" not in endpoint.welcome()
    endpoint.routes[switch] = {"on": True}
    endpoint.material = {"read": INDEX, "board": BOARD}
    later = endpoint.welcome()
    assert later["source_status"] == "ready" and "history" not in later


def test_empty_requires_both_sources_and_is_not_repeated(endpoint: Endpoint) -> None:
    endpoint.complete()
    endpoint.material = {
        "read": {
            **INDEX,
            "wiki_index": {"project_id": PROJECT, "landing": None, "pages": []},
        },
        "board": {"project_id": PROJECT, "tasks": {"items": []}},
    }
    reply = endpoint.welcome()
    assert reply["source_status"] == "empty" and reply["sources"] == []
    assert not endpoint.welcome()


def test_progress_and_an_unrelated_continue_do_not_consume_the_original(
    endpoint: Endpoint,
) -> None:
    digest = native.local.digest(ORIGIN)
    endpoint.complete(invitation_session=digest)
    provider = EverosMemoryProvider()
    provider.initialize("different")
    continued = {"purpose": "continue", "project_id": PROJECT}
    for args in ({}, {"purpose": "continue"}, continued):
        reply = json.loads(provider.handle_tool_call("everos_status", args))
        assert reply["ok"]
        assert "welcome" not in reply
    provider.initialize(ORIGIN)
    for args in ({}, {"purpose": "continue", "project_id": "other"}):
        reply = json.loads(provider.handle_tool_call("everos_status", args))
        assert reply["ok"] and "welcome" not in reply
    assert applications.awaiting_introduction(endpoint.cfg, endpoint.joined)
    assert not {"board", "read", "/me/assistant-scope/prompt"}.intersection(
        endpoint.calls
    )
    final = json.loads(
        provider.handle_tool_call("everos_status", {"purpose": "continue"})
    )
    assert final["welcome"]["source_status"] == "ready"
    guide = final["welcome"]["introduction"]
    assert "**" in guide
    assert "## 近期贡献者（按 Git 署名）" in guide
    assert "each contributor" in guide and "concrete change" in guide
    assert "no identity disclaimer" in guide
    assert guide.index("## 项目简介") < guide.index("## 项目当前重点") < guide.index("## 成员近期工作")
    assert not applications.awaiting_introduction(endpoint.cfg, endpoint.joined)
    saved = applications.file_for(endpoint.cfg).read_text()
    assert ORIGIN not in saved and ACCOUNT["key"] not in saved
    assert all(set(row) == {"completed", "introduced"} for row in json.loads(saved))


def test_unknown_origin_is_not_a_unique_request(endpoint: Endpoint) -> None:
    endpoint.complete()
    provider = EverosMemoryProvider()
    provider.initialize(ORIGIN)
    for params in ({}, {"project_id": PROJECT}):
        followup = json.loads(
            provider.handle_tool_call(
                "everos_status", {"purpose": "continue", **params}
            )
        )
        assert "welcome" not in followup
    assert not {"read", "board", "/me/assistant-scope/prompt"}.intersection(
        endpoint.calls
    )
    assert applications.awaiting_introduction(endpoint.cfg, endpoint.joined)


def test_ambiguous_continue_never_picks_the_first_project(endpoint: Endpoint) -> None:
    origin = native.local.digest(ORIGIN)
    endpoint.complete(invitation_session=origin)
    another = {**endpoint.joined, "project_id": "other"}
    applications.keep(
        endpoint.cfg,
        {**another, "context": "b" * 64, "invitation_session": origin},
        remove=True,
        completed=another,
    )
    endpoint.routes["/me"] = {
        **ME,
        "projects": [
            *ME["projects"],
            {"id": "other", "name": "Atlas", "access": "member"},
        ],
    }
    provider = EverosMemoryProvider()
    provider.initialize(ORIGIN)
    reply = json.loads(
        provider.handle_tool_call("everos_status", {"purpose": "continue"})
    )
    assert "welcome" not in reply
    assert not {"read", "board", "/me/assistant-scope/prompt"}.intersection(
        endpoint.calls
    )
    explicit = json.loads(
        provider.handle_tool_call(
            "everos_status", {"purpose": "continue", "project_id": PROJECT}
        )
    )
    assert explicit["welcome"]["source_status"] == "ready"
    assert explicit["welcome"]["project_id"] == PROJECT
    assert applications.awaiting_introduction(endpoint.cfg, another)


def test_independent_offers_across_failed_read_and_new_access(
    endpoint: Endpoint,
) -> None:
    endpoint.complete()
    endpoint.routes["/me"] = {
        **ME,
        "projects": [{**ME["projects"][0], "access": "viewer"}],
    }
    endpoint.material = {"read": 502, "board": 503}
    first = endpoint.welcome()
    assert first["source_status"] == "unavailable" and "personal_memory" not in first
    assert "history" not in first
    endpoint.routes["/me"] = ME
    endpoint.material = {"read": INDEX, "board": BOARD}
    second = endpoint.welcome()
    assert second["history"] and "personal_memory" not in second
    assert endpoint.calls.count("/me/assistant-scope/prompt") == 0


def test_concurrent_preparations_deliver_only_one_copy(endpoint: Endpoint) -> None:
    endpoint.complete()
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: endpoint.welcome(), range(4)))
    assert sum(bool(row.get("sources")) for row in results) == 1
    assert sum(bool(row.get("history")) for row in results) == 1
    assert endpoint.calls.count("/me/assistant-scope/prompt") == 0


def test_identity_change_during_read_discloses_nothing(endpoint: Endpoint) -> None:
    endpoint.complete()

    def switch() -> None:
        endpoint.cfg.client_config.write_text(json.dumps({**ACCOUNT, "key": "other"}))

    endpoint.before_reply = switch
    assert not endpoint.welcome()
    assert applications.awaiting_introduction(endpoint.cfg, endpoint.joined)
    assert "/me/assistant-scope/prompt" not in endpoint.calls


def test_normal_first_turn_has_no_troubleshooting_instructions() -> None:
    for lang in ("en", "zh"):
        report = automation_review(lang, {})
        assert report["automation"]["installation"] == "present"
        assert report["automation"]["unverified"] == ["capture", "recall"]
        assert not report.get("hook_guide")


@pytest.mark.parametrize(
    ("answer", "expected"),
    [
        (None, "unanswered"),
        ("cancel", "cancelled"),
        ("decline", "cancelled"),
        ("timeout", "timed_out"),
        ("busy", "busy"),
    ],
)
def test_no_unattended_choice_is_a_cancellation_or_a_change(
    endpoint: Endpoint,
    monkeypatch: pytest.MonkeyPatch,
    answer: str | None,
    expected: str,
) -> None:
    provider = EverosMemoryProvider()
    provider.initialize(ORIGIN)
    prompt = threading.Lock()
    provider._recording_prompt = prompt
    monkeypatch.setitem(
        sys.modules,
        "gateway.session_context",
        SimpleNamespace(get_session_env=lambda _: ORIGIN),
    )
    monkeypatch.setitem(
        sys.modules,
        "tools.approval_prompt",
        SimpleNamespace(request_elicitation_consent=lambda *args, **kwargs: answer),
    )
    if answer == "busy":
        prompt.acquire()
    state = provider._controls(ORIGIN).read()

    def ask(details: str, action: str) -> str:
        return interaction.recording_response(
            provider, ORIGIN, state["privacy_gen"], details, action
        )

    reply = run_choose_recording(
        native, endpoint.cfg, {"setting": "outside_projects"}, ask
    )
    assert reply["status"] == expected
    assert Counter(endpoint.calls)["/me/assistant-scope"] == 1


@pytest.mark.parametrize(
    "status",
    [
        None,
        "unverified",
        "awaiting_confirmation",
        "needs_confirmation",
        "pending_approval",
    ],
)
def test_retained_request_does_not_imply_approval_is_pending(
    endpoint: Endpoint, status: str | None
) -> None:
    context = "A" * 26
    row = {
        **endpoint.joined,
        "context": native.service.request_context(context),
        **({"last_status": status} if status else {}),
    }
    applications.keep(endpoint.cfg, row)
    held = held_request(native, endpoint.cfg, SERVER, context)
    assert held and held["data"]["status"] == (status or "unverified")
    assert ("administrator approval" in held["message"]) is (
        status == "pending_approval"
    )
    assert not endpoint.calls


def test_real_project_read_reuses_material_for_legacy_receipt(
    endpoint: Endpoint,
) -> None:
    endpoint.complete()
    endpoint.user_read = True
    provider = EverosMemoryProvider()
    provider.initialize(ORIGIN)
    reply = json.loads(
        provider.handle_tool_call(
            "everos_read", {"project_id": PROJECT, "ref": "wiki:index.md"}
        )
    )
    assert reply["ok"] and reply["welcome"]["source_status"] == "ready"
    assert endpoint.calls.count("read") == endpoint.calls.count("board") == 1
    assert not endpoint.welcome()


@pytest.mark.parametrize("permission", ["viewer", "revoked", "archived", "incomplete"])
def test_only_current_project_permissions_allow_followup(
    endpoint: Endpoint, permission: str
) -> None:
    endpoint.complete()
    member = ME["projects"][0]
    updated = {
        "viewer": {"projects": [{**member, "access": "viewer"}]},
        "revoked": {"projects": []},
        "archived": {"projects": [{**member, "archived_at": "2026-12-10"}]},
        "incomplete": {"has_more": True},
    }[permission]
    endpoint.routes["/me"] = {**ME, **updated}
    reply = endpoint.welcome()
    if permission == "viewer":
        assert reply["source_status"] == "ready" and "history" not in reply
    else:
        assert not reply
        assert not {"read", "board", "/me/assistant-scope/prompt"}.intersection(
            endpoint.calls
        )
        assert applications.awaiting_introduction(endpoint.cfg, endpoint.joined)


@pytest.mark.parametrize(
    ("pending", "action"), [(False, "join"), (True, "join"), (True, "join_only")]
)
def test_original_request_recovers_on_the_first_relevant_turn(
    endpoint: Endpoint, pending: bool, action: str
) -> None:
    token = json.dumps({"u": SERVER, "s": "unit-test-only", "k": "project"})
    code = "evr-inv-" + base64.b32encode(token.encode()).decode().lower().rstrip("=")
    provider = EverosMemoryProvider()
    provider.initialize(ORIGIN)
    endpoint.routes["/me"] = {**ME, "projects": []}
    target = {"project_id": PROJECT, "subject_id": "me", "project_name": "Atlas"}
    preview = "/collab/invites/preview"
    redeem = "/collab/invites/redeem"
    status = "/collab/invites/status"
    endpoint.routes[preview] = {
        **target,
        "require_approval": pending,
        "status": "available",
        "supports_application_status": True,
    }
    endpoint.routes[redeem] = {
        **target,
        "status": "pending_approval" if pending else "joined",
        "key_reused": True,
        "request_id": "original",
    }
    args = {"code": code, "action": action, "expectedProject": "Atlas"}
    result = json.loads(provider.handle_tool_call("everos_join", args))
    assert result["ok"], result.get("message")
    assert code not in json.dumps(result)
    if pending:
        assert result["data"]["status"] == "pending_approval"
        assert "sources" not in result
        [held] = applications.read(endpoint.cfg)
        assert held["invitation_session"] == native.local.digest(ORIGIN)
        assert "invitation_session" not in result["data"]
        endpoint.routes["/me"] = ME
        query = {"project_id": PROJECT}
        for stage in (
            "awaiting_confirmation",
            "needs_confirmation",
            "unverified",
            "joined",
        ):
            endpoint.routes[status] = {
                **target,
                "request_id": "original",
                "status": stage,
            }
            progress = json.loads(provider.handle_tool_call("everos_status", query))
            assert progress["applications"][0]["status"] == stage
            assert progress["requested_project"] == {
                "project_id": PROJECT,
                "project_name": "Atlas",
                "access": "member",
            }
            assert progress["project_id"] is None
            assert "welcome" not in progress
            assert len(applications.read(endpoint.cfg)) == int(stage != "joined")
            if stage != "joined":
                again = json.loads(provider.handle_tool_call("everos_join", args))
                assert again["data"]["status"] == stage
        assert not {"read", "board", "/me/assistant-scope/prompt"}.intersection(
            endpoint.calls
        )
        continued = {"purpose": "continue", **query}
        result = json.loads(provider.handle_tool_call("everos_status", continued)).get(
            "welcome", {}
        )
    else:
        result = result["welcome"]
    if action == "join_only":
        assert not result
        assert not {"read", "board"}.intersection(endpoint.calls)
    else:
        assert result["source_status"] == "ready"
        assert endpoint.calls.count("read") == endpoint.calls.count("board") == 1
        again = json.loads(provider.handle_tool_call("everos_join", args))
        assert again["ok"] and again["data"]["already_joined"]
        assert "welcome" not in again
    assert endpoint.calls.count(redeem) == 1

@pytest.mark.parametrize("mode", ["readonly", "off", "unknown"])
def test_restricted_invitation_skips_history(endpoint: Endpoint, mode: str) -> None:
    endpoint.complete()
    endpoint.routes["/me/assistant-scope"] = {**SCOPE, "project_modes": {PROJECT: mode}}
    result = endpoint.welcome()
    assert result["source_status"] == "ready"
    assert "history" not in result


@pytest.mark.parametrize("folder", ["linked", "not_linked", "no_links", "unknown"])
def test_invitation_setup_is_read_only(endpoint: Endpoint, tmp_path: Path, folder: str) -> None:
    endpoint.complete()
    cwd = str(tmp_path.resolve())
    value = cwd if folder == "linked" else "/some/other/path"
    anchors = [] if folder == "no_links" else [{"kind": "path", "value": value}]
    endpoint.routes["/projects/" + PROJECT] = {
        "id": PROJECT if folder != "unknown" else "other", "anchors": anchors,
    }
    result = endpoint.welcome(cwd=cwd)
    assert result["setup"]["folder"] == folder
    assert result["setup"]["assistant"] == "verified"
    assert result["setup"]["conversation"] == "unassigned"
    assert cwd not in json.dumps(result)
    if folder != "unknown":
        assert "30 days" in result["history"]
    assert not endpoint.welcome(cwd=cwd)
