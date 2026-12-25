"""Keep native memory ownership and permission checks in force through retries."""

from __future__ import annotations

import ast
import json
import sys
from contextlib import closing
from dataclasses import replace
from pathlib import Path

import pytest
from test_controls import _connected, _turn

from hermes.core.history.reconciliation import message_aliases
from hermes.core.memory.guard import prepare_batch
from hermes.infra.consolidation import (
    connection_key,
    mutate_consolidation_entry,
    read_consolidation_entry,
)
from hermes.ports.client import ClientConfig
from hermes.ports.memory import ControlBlockedError

PLUGIN = Path(__file__).resolve().parents[1]
SID = "controls-history"


@pytest.mark.parametrize(
    "module", ["session", "guarded_client", "history_sync", "consolidation"]
)
def test_memory_use_cases_only_depend_on_ports_and_policy(module: str) -> None:
    tree = ast.parse((PLUGIN / "application" / f"{module}.py").read_text())
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.level >= 2:
            assert (node.module or "").split(".")[0] in {"core", "ports"}, node.lineno


def test_a_stale_writer_cannot_replace_the_current_session_ledger() -> None:
    state = {"engine_id": "chat-r2", "sent": {"sent": 1}, "pending": {}}
    row = {"message_id": "new", "timestamp": 2, "content": "latest"}
    assert prepare_batch(state, "chat-r2", [row]) == [row]
    saved = json.dumps(state)
    with pytest.raises(ControlBlockedError):
        prepare_batch(state, "chat", [row])
    assert json.dumps(state) == saved


def test_pending_batch_must_still_match_the_authorized_payload() -> None:
    state = {"engine_id": "chat", "sent": {}, "pending": {}}
    row = {"message_id": "same-id", "timestamp": 2, "content": "first"}
    assert prepare_batch(state, "chat", [row]) == [row]
    assert prepare_batch(state, "chat", [{**row, "timestamp": 3}]) == [row]
    with pytest.raises(ControlBlockedError):
        prepare_batch(state, "chat", [{**row, "content": "second"}])


def test_reconciliation_never_reassigns_an_already_consumed_alias() -> None:
    def row(mid: str) -> dict[str, str]:
        return {"message_id": mid, "role": "user", "content": "ok", "sender_id": "u"}

    remote = [row("legacy-1"), row("legacy-2")]
    existing = {"local-1": "legacy-1"}
    assert message_aliases([row("local-1"), row("local-2")], remote, existing) == {
        **existing,
        "local-2": "legacy-2",
    }


def test_consolidation_uses_the_cross_host_space_key(tmp_path: Path) -> None:
    source = ClientConfig(
        "http://localhost", "test", "u", "default", tmp_path / "client.json"
    )
    a = replace(source, space_id="first")
    b = replace(source, space_id="second")
    legacy = json.loads(connection_key(source))
    assert len(legacy) == 4
    assert json.loads(connection_key(a)) == [*legacy, "first"]
    assert mutate_consolidation_entry(a, lambda _: {"pendingTaskId": "task-a"})[0]
    assert read_consolidation_entry(a)["pendingTaskId"] == "task-a"
    assert read_consolidation_entry(b) == {}


@pytest.mark.parametrize("access", ["viewer", "removed"])
def test_manual_sync_checks_existing_project_before_reading_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, access: str
) -> None:
    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        controls = provider._controls(SID)
        with controls.locked() as state:
            state["initial_project"] = state["project_id"] = "proj-hermes"
            state["upload"] = False
            controls.save(state)
        if access == "removed":
            service.projects = []
        else:
            service.projects[0]["access"] = access
        reads = []

        def history(sid: str) -> list[dict]:
            reads.append(sid)
            return _turn(0, mod._now_ms(), "must remain local")

        monkeypatch.setattr(provider, "_history", history)
        result = provider.run_command("sync", "", session_id=SID)
        assert "synced all" not in result and not reads
        assert controls.read()["upload"] is False
        assert not service.only("POST", "/api/v3/memories/add")


def test_manual_personal_sync_never_retargets_a_gone_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        provider.sync_turn("first", "response")
        controls = provider._controls(SID)
        assert controls.read()["project_id"] == "proj-hermes"
        service.gone_session_ids.add(SID)
        monkeypatch.setattr(
            provider, "_history", lambda sid: _turn(0, mod._now_ms(), "private")
        )
        before = len(service.calls)
        result = provider.run_command("sync", "--personal", session_id=SID)
        assert "synced all" not in result
        assert controls.read()["project_id"] == "proj-hermes"
        assert all(call["method"] == "GET" for call in service.calls[before:])


def test_automatic_denial_cannot_be_replayed_on_permission_restore(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        old = _turn(1, mod._now_ms() - 5000, "before")
        denied = _turn(2, mod._now_ms() - 3000, "denied")
        provider.sync_turn("before", "answer", messages=old)
        assert len(service.stored_messages[SID]) == 2
        service.projects[0]["access"] = "viewer"
        provider.sync_turn("denied", "answer", messages=old + denied)
        service.projects[0]["access"] = "member"
        provider.sync_turn("denied", "answer", messages=old + denied)
        fresh = _turn(3, mod._now_ms() + 2000, "after")
        provider.sync_turn("after", "answer", messages=old + denied + fresh)
        monkeypatch.setattr(provider, "_history", lambda sid: old + denied + fresh)
        provider.run_command("sync", "", session_id=SID)
        saved = [r["content"] for r in service.stored_messages[SID].values()]
        assert saved == ["before", "answer before", "after", "answer after"]
        assert "denied" not in json.dumps(service.calls)


def test_recall_never_falls_back_to_raw_injected_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        provider.prefetch("Recall the launch notes from last week")
        assert service.only("POST", "/api/v3/memories/search")
        before = len(service.calls)
        assert not provider.prefetch("<attachment>discarded text</attachment>")
        assert "discarded text" not in json.dumps(service.calls[before:])


def test_delegation_never_stages_a_private_link_in_the_pending_ledger(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        provider.on_delegation("summarize notes", "regular answer")
        provider._drain_pending()
        assert service.stored_messages[SID]
        private = "/join/" + "a" * 26
        provider.on_delegation("review", private)
        provider._drain_pending()
        assert private not in json.dumps(provider._controls(SID).read())
        assert private not in json.dumps(service.calls)


def test_anchor_resolution_separates_plain_paths_from_broken_repositories(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hermes.infra.git import resolve_anchors

    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path.resolve()))

    path = tmp_path / "plain"
    path.mkdir()
    assert resolve_anchors(str(path)) == ["path=" + str(path.resolve())]
    (path / ".git").mkdir()
    nested = path / "nested"
    nested.mkdir()
    for folder in (path, nested):
        with pytest.raises(ValueError):
            resolve_anchors(str(folder))


def test_git_probe_unavailable_or_timed_out_does_not_authorize_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import subprocess

    from hermes.infra.git import resolve_anchors

    repo = tmp_path / "repo"
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    assert resolve_anchors(str(repo)) == ["path=" + str(repo.resolve())]
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(ValueError):
        resolve_anchors(str(repo))
    if sys.platform != "win32":
        stalled = tmp_path / "git"
        stalled.write_text("#!/bin/sh\nexec /bin/sleep 10\n")
        stalled.chmod(0o700)
        with pytest.raises(ValueError):
            resolve_anchors(str(repo))


def test_unusable_origin_does_not_authorize_a_path_only_match(tmp_path: Path) -> None:
    import subprocess

    from hermes.infra.git import resolve_anchors

    repo = tmp_path / "repo"
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    subprocess.run(
        ["git", "-C", str(repo), "config", "remote.origin.url", "invalid"], check=True
    )
    with pytest.raises(ValueError):
        resolve_anchors(str(repo))


@pytest.mark.parametrize("denied", ["project", "paused", "unknown"])
def test_personal_mode_cannot_unlock_local_project_or_pause_when_service_lost_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, denied: str
) -> None:
    _, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        controls = provider._controls(SID)
        service.missing_session_ids.add(SID)
        with controls.locked() as state:
            if denied == "project":
                state["initial_project"] = "proj-hermes"
            else:
                state["recording_pause"] = denied
            controls.save(state)
        original = controls.read()
        reply = provider.run_command("personal", "", session_id=SID)
        assert "personal mode is active" not in reply
        assert controls.read() == original


def test_missing_host_directory_cannot_prove_recording_permission(
    tmp_path: Path,
) -> None:
    from hermes.infra.git import (
        resolve_anchors,
        resolve_recording_anchors,
    )

    missing = str(tmp_path / "deleted")
    assert resolve_anchors(missing) == ["path=" + missing]
    with pytest.raises(ValueError):
        resolve_recording_anchors(missing)


def test_unverified_scope_fails_closed_without_project_modes() -> None:
    from hermes.core.memory.scope import recording_block

    known = [{"id": "p", "access": "member"}]
    for scope in (
        {"outside_projects": False},
        {"outside_projects": True},
        {"project_modes": {}},
        {"outside_projects": 1, "project_modes": {}},
        {"outside_projects": True, "project_modes": {"p": "invalid"}},
        {"outside_projects": True, "project_modes": {"": "collab"}},
        {"outside_projects": True, "project_ids": None},
    ):
        assert recording_block(scope, known, "p") == "scope"
        assert recording_block(scope, known, None) == "scope"
    assert recording_block({"outside_projects": True, "project_modes": {}}, [{}], None)


def test_mismatched_open_receipt_cannot_retarget_or_advance_a_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        controls = provider._controls(SID)
        with controls.locked() as state:
            # This conversation was previously confirmed outside a project.
            state["initial_project"] = None
            controls.save(state)
        # The local test endpoint responds with a project even on a personal open.
        provider.sync_turn("stay private", "not for this project")
        assert service.opened_sessions[SID] == "proj-hermes"
        after = controls.read()
        assert after["initial_project"] is None and "project_id" not in after
        assert not after["sent"] and not after["pending"]
        assert not service.only("POST", "/api/v3/memories/add")


def test_verification_before_commit_catches_permission_loss_during_sync(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        controls = provider._controls(SID)
        before = controls.read()
        observed = []

        def read_snapshot(sid: str) -> list[dict]:
            observed.append(sid)
            service.projects[0]["access"] = "viewer"
            return _turn(1, mod._now_ms(), "private after revocation")

        monkeypatch.setattr(provider, "_history", read_snapshot)
        result = provider.run_command("sync", "", session_id=SID)
        assert observed == [SID]
        assert "synced all" not in result
        assert controls.read() == before
        assert not service.only("POST", "/api/v3/sessions")
        assert "private after revocation" not in json.dumps(service.calls)


def test_original_session_is_checked_before_requiring_a_local_checkout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        monkeypatch.setattr(provider, "_resolve_cwd", lambda: str(tmp_path / "moved"))
        provider.sync_turn("same session", "answer")
        assert service.stored_messages[SID]
        assert provider._controls(SID).read()["project_id"] == "proj-hermes"
        new = "other-conversation"
        service.missing_session_ids.add(new)
        provider.sync_turn("no folder", "pause this turn", session_id=new)
        assert new not in service.opened_sessions
        assert "pause this turn" not in json.dumps(service.calls)


def test_cleanup_tool_filters_the_whole_original_turn_even_with_hidden_arguments() -> (
    None
):
    from hermes.adapters.hosts.hermes.transcript import (
        _map_turn_messages,
    )

    repeated = {"role": "user", "content": "same"}
    raw = [
        repeated,
        {
            "role": "assistant",
            "content": "clean up",
            "tool_calls": [
                {
                    "id": "c",
                    "name": "everos_memory_purge",
                    "arguments": "/join/" + "a" * 26,
                }
            ],
        },
        {"role": "tool", "tool_call_id": "c", "content": "erased value"},
        {"role": "user", "content": "<memory-context>old</memory-context>/everos:off"},
        {"role": "assistant", "content": "command result"},
        repeated,
        {"role": "assistant", "content": "fresh"},
    ]
    mapped = _map_turn_messages(
        raw, user_id="u", agent_id="agent", engine_session_id="chat"
    )
    assert [row["content"] for row in mapped] == ["same", "fresh"]


def test_hidden_credential_in_a_caption_or_profile_never_reaches_recall() -> None:
    from hermes.adapters.hosts.hermes.recall_block import _render_recall

    private = "/join/" + "a" * 26
    items = [
        {"type": "message", "content": "keep this"},
        {
            "type": "message",
            "content": "skip this",
            "related_pictures": [{"content": private}],
        },
    ]
    snippet, _, _ = _render_recall(items, {"content": private})
    assert "keep this" in snippet
    assert "skip this" not in snippet and private not in snippet


@pytest.mark.parametrize(
    "boundary", [{}, {"_compressed_summary": True, "timestamp": 5}, {"timestamp": 2}]
)
def test_authorized_history_needs_a_complete_turn_after_a_gap(boundary: dict) -> None:
    from hermes.adapters.hosts.hermes.transcript import _eligible_turns

    interrupted = [
        {"role": "user", "timestamp": 4},
        {"role": "assistant", **boundary},
        {"role": "assistant", "timestamp": 6},
    ]
    assert not _eligible_turns(interrupted, 3000)
    complete = [{"role": "user", "timestamp": 7}, {"role": "assistant", "timestamp": 8}]
    assert _eligible_turns(interrupted + complete, 3000) == complete


def test_off_releases_control_lock_and_rechecks_for_a_newer_on(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import threading
    from concurrent.futures import ThreadPoolExecutor

    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        provider.sync_turn("first", "answer")
        original = mod.Everos2Client.get_session
        checking = threading.Event()
        release = threading.Event()

        def paused_check(self, sid, **kwargs):
            result = original(self, sid, **kwargs)
            checking.set()
            release.wait(timeout=5)
            return result

        monkeypatch.setattr(mod.Everos2Client, "get_session", paused_check)
        before = len(service.calls)
        with ThreadPoolExecutor(max_workers=2) as pool:
            off = pool.submit(provider.run_command, "off", "", session_id=SID)
            assert checking.wait(timeout=3)
            try:
                on = pool.submit(provider.run_command, "on", "", session_id=SID)
                assert "upload is on" in on.result(timeout=2)
            finally:
                release.set()
            assert "superseded" in off.result(timeout=3)
        assert provider._controls(SID).read()["upload"]
        assert all(row["method"] == "GET" for row in service.calls[before:])


def test_off_seals_nothing_on_a_different_service_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        provider.sync_turn("first", "answer")
        original = mod.Everos2Client.get_session

        def changed(self, sid, **kwargs):
            return {**original(self, sid, **kwargs), "project_id": "other"}

        monkeypatch.setattr(mod.Everos2Client, "get_session", changed)
        before = len(service.calls)
        reply = provider.run_command("off", "", session_id=SID)
        assert "upload is off" in reply and "failed" in reply
        assert provider._controls(SID).read()["upload"] is False
        assert all(row["method"] == "GET" for row in service.calls[before:])


@pytest.mark.parametrize("fork", ["_branched_from", "_delegate_from", "_reset_from"])
def test_native_history_includes_only_confirmed_compression_edges(fork: str) -> None:
    from hermes.adapters.hosts.hermes.history import _read_conversation

    class LocalTranscript:
        rows = {
            "earlier": {"end_reason": "compression"},
            "parent": {
                "end_reason": "compression",
                "parent_session_id": "earlier",
                "model_config": json.dumps({fork: "earlier"}),
            },
            "current": {"parent_session_id": "parent"},
        }
        reads: list[str] = []

        def get_session(self, sid: str) -> dict:
            return self.rows[sid]

        def get_messages_as_conversation(
            self,
            sid: str,
            *,
            include_ancestors: bool,
            include_compacted: bool,
            include_row_ids: bool,
        ) -> list[dict]:
            assert not include_ancestors and include_compacted and include_row_ids
            self.reads.append(sid)
            return [{"role": "user", "content": sid, "session_id": sid}]

    source = LocalTranscript()
    rows = _read_conversation(source, "current")
    assert [row["content"] for row in rows] == source.reads == ["parent", "current"]
    source.reads.clear()
    source.rows["parent"].update(parent_session_id="current", model_config={})
    source.rows["current"]["end_reason"] = "compression"
    with pytest.raises(ControlBlockedError, match="cyclic"):
        _read_conversation(source, "current")
    assert not source.reads


def test_old_history_api_remains_current_session_only() -> None:
    from hermes.adapters.hosts.hermes.history import _read_conversation

    class LegacyTranscript:
        def get_session(self, sid: str) -> dict:
            assert sid == "current"
            return {"parent_session_id": "earlier"}

        def get_messages_as_conversation(self, sid: str) -> list[dict]:
            assert sid == "current"
            return [
                {"content": "unrelated", "session_id": "other"},
                {"content": "current"},
            ]

    assert _read_conversation(LegacyTranscript(), "current") == [{"content": "current"}]


def test_retry_refilters_whole_turn_when_the_host_appends_cleanup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        service.fail_next_adds = 1
        first = _turn(1, mod._now_ms(), "clean up this private note")
        provider.sync_turn("", "", messages=first)
        assert provider._controls(SID).read()["pending"]
        final = [
            *first,
            {
                "role": "assistant",
                "tool_calls": [
                    {"id": "c", "function": {"name": "everos_memory_purge"}}
                ],
            },
            {"role": "tool", "tool_call_id": "c", "content": "cleared"},
        ]
        before = len(service.calls)
        provider.sync_turn("", "", messages=final)
        assert not any(
            c["path"] == "/api/v3/memories/add" for c in service.calls[before:]
        )
        assert not provider._controls(SID).read()["pending"]
        assert SID not in provider._pending_batch


def test_plaintext_legacy_pending_is_compacted_without_changing_retry_timestamp(
    tmp_path: Path,
) -> None:
    from hermes.infra.session_controls import SessionControls

    cfg = ClientConfig(
        "http://localhost", "local", "u", "test", tmp_path / "client.json"
    )
    controls = SessionControls(cfg, "chat")
    row = {
        "message_id": "original",
        "timestamp": 100,
        "role": "user",
        "sender_id": "u",
        "content": "sensitive unfinished turn",
    }
    # Simulate the on-disk representation from the previous version.
    with controls.locked() as state:
        state["pending"] = {"original": row}
        controls.path.write_text(json.dumps(state))
    restored = controls.read()
    assert row["content"] not in controls.path.read_text()
    assert isinstance(restored["pending"]["original"], list)
    retry = {**row, "timestamp": 200}
    assert prepare_batch(restored, "chat", [retry]) == [row]
    assert row["content"] not in json.dumps(restored)
    with pytest.raises(ControlBlockedError):
        prepare_batch(restored, "chat", [{**retry, "sender_id": "someone else"}])


def test_an_ambiguous_batch_is_rejected_before_persisting_any_receipts() -> None:
    state = {"engine_id": "chat", "sent": {}, "pending": {}}
    row = {"message_id": "one", "content": "first", "timestamp": 100}
    with pytest.raises(ControlBlockedError):
        prepare_batch(state, "chat", [row, {**row, "content": "changed"}])
    assert not state["pending"]
    assert prepare_batch(state, "chat", [row, row]) == [row]


def test_in_flight_retry_keeps_only_receipts_before_resending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        service.fail_after_commit_adds = 1
        first = _turn(1, mod._now_ms(), "keep only the receipt")
        provider.sync_turn("", "", messages=first)
        controls = provider._controls(SID)
        assert controls.read()["pending"]
        assert "keep only the receipt" not in controls.path.read_text()
        assert "keep only the receipt" not in repr(provider._pending_batch)
        retry = [{**row, "timestamp": row["timestamp"] + 500} for row in first]
        provider.sync_turn("", "", messages=retry)
        calls = service.only("POST", "/api/v3/memories/add")
        assert len(calls) == 2 and calls[0]["body"] == calls[1]["body"]
        assert not controls.read()["pending"]
        assert len(service.stored_messages[SID]) == 2
        assert not service.duplicate_id_conflicts


@pytest.mark.parametrize("operation", ["search", "add_messages"])
def test_late_denial_is_not_replayed_on_the_next_successful_turn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    from importlib import import_module

    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        permission = import_module(f"{mod.__name__}.ports.memory").PermissionLostError
        private = _turn(1, mod._now_ms() - 1000, "private during revocation")

        def rejected(*args, **kwargs):
            raise permission("no access", status=403)

        with monkeypatch.context() as attempt:
            attempt.setattr(mod.Everos2Client, operation, rejected)
            if operation == "search":
                assert not provider.prefetch(private[0]["content"])
            else:
                provider.sync_turn("", "", messages=private)
        controls = provider._controls(SID)
        assert controls.read()["connection_since"] > private[0]["timestamp"]
        assert not controls.read()["pending"]
        restored = _turn(2, mod._now_ms() + 1000, "permitted")
        provider.sync_turn("", "", messages=private + restored)
        assert [row["content"] for row in service.stored_messages[SID].values()] == [
            "permitted",
            "answer permitted",
        ]


def test_invalid_explicit_git_directory_is_not_an_ordinary_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hermes.infra.git import resolve_recording_anchors

    monkeypatch.setenv("GIT_DIR", str(tmp_path / "broken.git"))
    with pytest.raises(ValueError):
        resolve_recording_anchors(str(tmp_path))


@pytest.mark.parametrize(
    "when", ["lookup", "before_open", "open", "resume", "between", "append"]
)
def test_manual_sync_stops_at_deletion_without_rotating_or_replaying(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, when: str
) -> None:
    from importlib import import_module

    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        provider.sync_turn("before", "answer")
        controls = provider._controls(SID)
        with controls.locked() as state:
            state["upload"] = False
            controls.save(state)
        reads = []

        def history(sid):
            reads.append(sid)
            if when == "before_open":
                service.gone_session_ids.add(sid)
            return _turn(1, mod._now_ms() - 2000, "first") + _turn(
                2, mod._now_ms() - 1000, "later"
            )

        monkeypatch.setattr(provider, "_history", history)
        monkeypatch.setattr(provider, "_current_batch_size", lambda: 1)
        if when == "lookup":
            service.gone_session_ids.add(SID)
        api = mod.Everos2Client
        original_open = api.open_session
        original_add = api.add_messages
        original_resume = api.get_session_messages
        writes = []

        def opening(self, **kwargs):
            if when == "open":
                service.gone_session_ids.add(SID)
            return original_open(self, **kwargs)

        def resuming(self, *args, **kwargs):
            if when == "resume":
                gone = import_module(f"{mod.__name__}.ports.memory").SessionGoneError
                raise gone("purged", status=410)
            return original_resume(self, *args, **kwargs)

        def append(self, **kwargs):
            if when == "append" and writes:
                service.gone_session_ids.add(SID)
            result = original_add(self, **kwargs)
            writes.append(kwargs["session_id"])
            if when == "between":
                service.gone_session_ids.add(SID)
            return result

        monkeypatch.setattr(api, "open_session", opening)
        monkeypatch.setattr(api, "get_session_messages", resuming)
        monkeypatch.setattr(api, "add_messages", append)
        before = len(service.calls)
        reply = provider.run_command("sync", "", session_id=SID)
        assert ("deleted" in reply and "select" in reply and "confirm" in reply) or (
            "已删除" in reply and "重新筛选" in reply and "本人确认" in reply
        ), reply
        assert reads == ([] if when == "lookup" else [SID])
        assert writes == ([SID] if when in {"between", "append"} else [])
        state = controls.read()
        assert state["engine_id"] == SID and state["deleted_at"] and not state["upload"]
        assert not state["pending"] and SID + "-r2" not in service.opened_sessions
        assert "later" not in json.dumps(service.calls[before:])


def test_automatic_replacement_keeps_old_messages_out_of_native_sync_and_restart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mod, provider, service = _connected(tmp_path, monkeypatch)
    with closing(service):
        old = _turn(1, mod._now_ms() - 10_000, "deleted turn")
        provider.sync_turn("deleted turn", "answer deleted turn", messages=old)
        service.gone_session_ids.add(SID)
        del service.stored_messages[SID]
        monkeypatch.setattr(provider, "_history", lambda sid: old)
        assert "synced all" not in provider.run_command("sync", "", session_id=SID)
        fresh = _turn(2, mod._now_ms() + 1000, "fresh")
        provider.sync_turn("fresh", "answer fresh", messages=old + fresh)
        replacement = SID + "-r2"
        assert list(
            row["content"] for row in service.stored_messages[replacement].values()
        ) == ["fresh", "answer fresh"]
        resumed = mod.EverosMemoryProvider()
        resumed.initialize(SID, cwd=str(tmp_path))
        undated = [{k: v for k, v in r.items() if k != "timestamp"} for r in old]
        resumed.sync_turn("deleted turn", "answer deleted turn", messages=undated)
        resumed.sync_turn("deleted turn", "answer deleted turn")
        monkeypatch.setattr(resumed, "_history", lambda sid: old + fresh)
        resumed.run_command("sync", "", session_id=SID)
        assert list(
            row["content"] for row in service.stored_messages[replacement].values()
        ) == ["fresh", "answer fresh"]
