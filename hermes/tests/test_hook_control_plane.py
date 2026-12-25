"""Control-plane request minimization, fallback, and fail-closed tests for Hermes."""

from __future__ import annotations

import json
import urllib.parse
from pathlib import Path
from typing import Any

import pytest
from test_controls import _connected, _turn

from hermes.adapters.services import results
from hermes.core.project.anchors import match_project_anchors


def _me_calls(calls: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        c
        for c in calls
        if c["method"] == "GET"
        and urllib.parse.urlsplit(c["path"]).path == "/api/v3/me"
    ]


def _paths(calls: list[dict[str, Any]]) -> list[tuple[str, str]]:
    return [(c["method"], urllib.parse.urlsplit(c["path"]).path) for c in calls]


def _include_set(path: str) -> set[str]:
    qs = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query)
    return {
        item.strip()
        for raw in qs.get("include", [])
        for item in raw.split(",")
        if item.strip()
    }


def test_project_session_merges_me_skips_restart_open_and_sends_project_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    sid = "cp-project"
    repo = tmp_path / "repo"
    repo.mkdir()
    engine.missing_session_ids.add(sid)
    engine.project_anchors["proj-hermes"] = [
        {"kind": "path", "value": str(repo.resolve())}
    ]
    provider.initialize(sid, cwd=str(repo))
    try:
        # Turn 1: first unresolved prefetch merges assistant_scope + anchors + session into 1 GET /me
        b1 = len(engine.calls)
        assert provider.prefetch("What is our deployment checklist?", session_id=sid)
        t1_pre = engine.calls[b1:]
        assert len(_me_calls(t1_pre)) == 1
        assert _include_set(_me_calls(t1_pre)[0]["path"]) == {
            "assistant_scope",
            "anchors",
            "session",
        }
        assert f"session_id={sid}" in _me_calls(t1_pre)[0]["path"]
        assert not any(
            p
            in (
                "/api/v3/me/assistant-scope",
                f"/api/v3/sessions/{sid}",
                "/api/v3/projects/proj-hermes",
            )
            for _, p in _paths(t1_pre)
        )
        assert (
            len(
                [
                    c
                    for c in t1_pre
                    if c["method"] == "POST" and c["path"] == "/api/v3/sessions"
                ]
            )
            == 1
        )

        # Turn 1 sync_turn: steady-state GET /me omits anchors, skips POST /sessions, passes project_id
        b2 = len(engine.calls)
        msgs1 = _turn(1, mod._now_ms(), "deploy checklist")
        provider.sync_turn("deploy checklist", "answer", session_id=sid, messages=msgs1)
        t1_sync = engine.calls[b2:]
        assert len(_me_calls(t1_sync)) == 1
        assert _include_set(_me_calls(t1_sync)[0]["path"]) == {
            "assistant_scope",
            "session",
        }
        assert not any(
            p
            in (
                "/api/v3/me/assistant-scope",
                "/api/v3/sessions",
                f"/api/v3/sessions/{sid}",
            )
            for _, p in _paths(t1_sync)
        )
        adds = [
            c
            for c in t1_sync
            if c["method"] == "POST" and c["path"] == "/api/v3/memories/add"
        ]
        assert len(adds) == 1 and adds[0]["body"]["project_id"] == "proj-hermes"

        # Turn 2 after full provider restart (empty in-memory _opened_sessions):
        # live GET /me confirms the session -> 0 POST /sessions, 0 legacy calls
        restarted = mod.EverosMemoryProvider()
        restarted.initialize(sid, cwd=str(repo))
        b3 = len(engine.calls)
        assert restarted.prefetch("Check rollback steps too", session_id=sid)
        msgs2 = msgs1 + _turn(2, mod._now_ms() + 1000, "rollback steps")
        restarted.sync_turn("rollback steps", "answer", session_id=sid, messages=msgs2)
        t2 = engine.calls[b3:]
        assert len(_me_calls(t2)) == 2
        assert all(
            _include_set(c["path"]) == {"assistant_scope", "session"}
            for c in _me_calls(t2)
        )
        assert not any(
            p
            in (
                "/api/v3/me/assistant-scope",
                "/api/v3/sessions",
                f"/api/v3/sessions/{sid}",
                "/api/v3/projects/proj-hermes",
                "/api/v3/me/recording-check",
            )
            for _, p in _paths(t2)
        )
        t2_adds = [
            c
            for c in t2
            if c["method"] == "POST" and c["path"] == "/api/v3/memories/add"
        ]
        assert len(t2_adds) == 1 and t2_adds[0]["body"]["project_id"] == "proj-hermes"

        # Delegation and seal (on_session_end) also carry project_id
        b4 = len(engine.calls)
        restarted.on_delegation("subtask", "subresult")
        restarted.on_session_end(msgs2)
        end_adds = [
            c
            for c in engine.calls[b4:]
            if c["method"] == "POST" and c["path"] == "/api/v3/memories/add"
        ]
        assert len(end_adds) == 2
        assert all(c["body"]["project_id"] == "proj-hermes" for c in end_adds)
        assert end_adds[-1]["body"]["end_of_session"] is True

        # /everos:off seal_after_off also carries project_id
        msgs3 = msgs2 + _turn(3, mod._now_ms() + 2000, "before off")
        restarted.sync_turn("before off", "answer", session_id=sid, messages=msgs3)
        b5 = len(engine.calls)
        assert "upload is off" in restarted.run_command("off", "", session_id=sid)
        off_seals = [
            c
            for c in engine.calls[b5:]
            if c["method"] == "POST" and c["path"] == "/api/v3/memories/add"
        ]
        assert len(off_seals) == 1
        assert off_seals[0]["body"]["project_id"] == "proj-hermes"
        assert off_seals[0]["body"]["end_of_session"] is True

        # /everos:sync passes project_id on add_messages and merges assistant_scope into /me
        b6 = len(engine.calls)
        msgs4 = msgs3 + _turn(4, mod._now_ms() + 3000, "manual sync")
        monkeypatch.setattr(restarted, "_history", lambda _sid: msgs4)
        assert "synced all" in restarted.run_command("sync", "", session_id=sid)
        sync_calls = engine.calls[b6:]
        assert not any(p == "/api/v3/me/assistant-scope" for _, p in _paths(sync_calls))
        sync_adds = [
            c
            for c in sync_calls
            if c["method"] == "POST" and c["path"] == "/api/v3/memories/add"
        ]
        assert sync_adds and all(
            c["body"]["project_id"] == "proj-hermes" for c in sync_adds
        )
    finally:
        engine.close()


def test_personal_session_stops_repeating_recording_check_only_after_server_confirmation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    engine.allow_personal_open = True
    engine.assistant_scope = {"outside_projects": False, "project_modes": {}}
    sid = "cp-personal"
    personal_dir = tmp_path / "personal"
    personal_dir.mkdir()
    engine.missing_session_ids.add(sid)
    provider.initialize(sid, cwd=str(personal_dir))
    try:
        # Turn 1 while outside_projects=False: pins hashes, does NOT open session, returns paused hint
        assert (
            provider.prefetch("Remember my personal shortcut", session_id=sid)
            == "EverOS automatic memory is paused for this conversation. Do not call EverOS tools unless the user explicitly asks."
        )
        assert len(engine.only("POST", "/api/v3/me/recording-check")) == 1
        assert "project_id" not in provider._controls(sid).read()

        # B1 guard: enable outside_projects before any server session exists -> MUST still check
        engine.assistant_scope = {"outside_projects": True, "project_modes": {}}
        b2 = len(engine.calls)
        assert provider.prefetch("Remember my personal shortcut now", session_id=sid)
        t2_checks = [
            c for c in engine.calls[b2:] if c["path"] == "/api/v3/me/recording-check"
        ]
        assert len(t2_checks) == 1
        assert engine.opened_sessions[sid] is None
        assert provider._controls(sid).read()["project_id"] is None

        # Turn 2 sync_turn + Turn 3 after restart: confirmed on server -> 0 recording-check, 0 POST /sessions
        b3 = len(engine.calls)
        msgs = _turn(1, mod._now_ms() + 1000, "personal note")
        provider.sync_turn("personal note", "ok", session_id=sid, messages=msgs)
        restarted = mod.EverosMemoryProvider()
        restarted.initialize(sid, cwd=str(personal_dir))
        assert restarted.prefetch("Follow up on personal note", session_id=sid)
        msgs2 = msgs + _turn(2, mod._now_ms() + 2000, "follow up")
        restarted.sync_turn("follow up", "ok", session_id=sid, messages=msgs2)
        steady = engine.calls[b3:]
        assert not any(
            p
            in (
                "/api/v3/me/recording-check",
                "/api/v3/sessions",
                "/api/v3/me/assistant-scope",
            )
            for _, p in _paths(steady)
        )
        adds = [
            c
            for c in steady
            if c["method"] == "POST" and c["path"] == "/api/v3/memories/add"
        ]
        assert len(adds) == 2 and all("project_id" not in c["body"] for c in adds)

        # Pending-approval personal session must never skip recording-check
        pending_sid = "cp-pending"
        engine.missing_session_ids.add(pending_sid)
        engine.recording_check_payload = {"pause": True, "pending_approval": True}
        p_prov = mod.EverosMemoryProvider()
        p_prov.initialize(pending_sid, cwd=str(personal_dir))
        bp = len(engine.calls)
        assert (
            p_prov.prefetch("Waiting for approval turn 1", session_id=pending_sid) == ""
        )
        assert (
            p_prov.prefetch("Waiting for approval turn 2", session_id=pending_sid) == ""
        )
        pending_checks = [
            c for c in engine.calls[bp:] if c["path"] == "/api/v3/me/recording-check"
        ]
        assert len(pending_checks) == 2
    finally:
        engine.close()


def test_may_recheck_original_uses_inline_anchors_without_legacy_probes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    engine.assistant_scope = {"outside_projects": False, "project_modes": {}}
    sid = "cp-recheck"
    repo = tmp_path / "later-joined-repo"
    repo.mkdir()
    engine.missing_session_ids.add(sid)
    provider.initialize(sid, cwd=str(repo))
    try:
        # Turn 1 before project exists: pins recording_hashes, sets rebaseline, returns paused hint
        assert (
            provider.prefetch("Start before joining project", session_id=sid)
            == "EverOS automatic memory is paused for this conversation. Do not call EverOS tools unless the user explicitly asks."
        )
        state = provider._controls(sid).read()
        assert state["initial_project"] is None and state.get("recording_hashes")

        # User joins project and project anchor appears on GET /me?include=anchors
        engine.project_anchors["proj-hermes"] = [
            {"kind": "path", "value": str(repo.resolve())}
        ]
        b = len(engine.calls)
        assert provider.prefetch("Retry after joining project", session_id=sid)
        recheck_calls = engine.calls[b:]
        assert len(_me_calls(recheck_calls)) == 1
        assert _include_set(_me_calls(recheck_calls)[0]["path"]) == {
            "assistant_scope",
            "anchors",
            "session",
        }
        assert not any(
            p
            in (
                "/api/v3/me/assistant-scope",
                f"/api/v3/sessions/{sid}",
                "/api/v3/projects/proj-hermes",
            )
            for _, p in _paths(recheck_calls)
        )
        assert engine.opened_sessions[sid] == "proj-hermes"
        assert provider._controls(sid).read()["project_id"] == "proj-hermes"
    finally:
        engine.close()


def test_console_toggle_takes_effect_immediately_and_midwrite_http_denial_fails_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    sid = "cp-toggle"
    provider.initialize(sid, cwd=str(tmp_path))
    try:
        m1 = _turn(1, mod._now_ms() - 5000, "turn one")
        provider.sync_turn("turn one", "ok", session_id=sid, messages=m1)
        assert len(engine.stored_messages[sid]) == 2

        # Immediate Console off toggle: live /me runs, zero client TTL delay, blocks both prefetch and sync_turn
        engine.assistant_scope = {
            "outside_projects": True,
            "project_modes": {"proj-hermes": "off"},
        }
        b_off_pre = len(engine.calls)
        assert (
            provider.prefetch("Should not recall while off", session_id=sid)
            == "EverOS automatic memory is paused for this conversation. Do not call EverOS tools unless the user explicitly asks."
        )
        off_pre = engine.calls[b_off_pre:]
        assert len(_me_calls(off_pre)) == 1
        assert not any(p == "/api/v3/memories/search" for _, p in _paths(off_pre))

        b_off_sync = len(engine.calls)
        m2 = m1 + _turn(2, mod._now_ms() + 500, "blocked after toggle")
        provider.sync_turn("blocked after toggle", "ok", session_id=sid, messages=m2)
        off_sync = engine.calls[b_off_sync:]
        assert len(_me_calls(off_sync)) == 1
        assert not any(p == "/api/v3/memories/add" for _, p in _paths(off_sync))

        # Re-enable in Console -> immediate HTTP 403 mid-write fails open without retrying without project_id
        engine.assistant_scope = {"outside_projects": True, "project_modes": {}}
        engine.next_add_error = (403, "FORBIDDEN", "project access revoked")
        b_403 = len(engine.calls)
        m3 = m2 + _turn(3, mod._now_ms() + 1000, "revoked mid write")
        provider.sync_turn("revoked mid write", "ok", session_id=sid, messages=m3)
        adds_403 = [
            c
            for c in engine.calls[b_403:]
            if c["method"] == "POST" and c["path"] == "/api/v3/memories/add"
        ]
        assert len(adds_403) == 1 and adds_403[0]["body"]["project_id"] == "proj-hermes"
        assert "revoked mid write" not in json.dumps(engine.stored_messages[sid])

        # Mid-write HTTP 409 conflict also fails open without detaching to personal memory
        engine.next_add_error = (409, "CONFLICT", "session project mismatch")
        b_409 = len(engine.calls)
        m4 = m3 + _turn(4, mod._now_ms() + 4000, "conflict mid write")
        provider.sync_turn("conflict mid write", "ok", session_id=sid, messages=m4)
        adds_409 = [
            c
            for c in engine.calls[b_409:]
            if c["method"] == "POST" and c["path"] == "/api/v3/memories/add"
        ]
        assert len(adds_409) == 1 and adds_409[0]["body"]["project_id"] == "proj-hermes"
        assert "conflict mid write" not in json.dumps(engine.stored_messages[sid])

        # Subsequent normal turn resumes cleanly after transient conflict
        m5 = m4 + _turn(5, mod._now_ms() + 7000, "recovered turn")
        provider.sync_turn("recovered turn", "ok", session_id=sid, messages=m5)
        assert "recovered turn" in json.dumps(engine.stored_messages[sid])
    finally:
        engine.close()


def test_legacy_server_falls_back_to_separate_endpoints(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    _, provider, engine = _connected(tmp_path, monkeypatch)
    engine.legacy_me = True
    sid = "cp-legacy"
    repo = tmp_path / "legacy-repo"
    repo.mkdir()
    engine.missing_session_ids.add(sid)
    engine.project_anchors["proj-hermes"] = [
        {"kind": "path", "value": str(repo.resolve())}
    ]
    provider.initialize(sid, cwd=str(repo))
    try:
        assert provider.prefetch("Check legacy fallback path", session_id=sid)
        paths = {p for _, p in _paths(engine.calls)}
        assert "/api/v3/me/assistant-scope" in paths
        assert f"/api/v3/sessions/{sid}" in paths
        assert "/api/v3/projects/proj-hermes" in paths
        assert engine.opened_sessions[sid] == "proj-hermes"
    finally:
        engine.close()


def test_restarted_provider_recovers_midwrite_410_after_skipped_open(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    sid = "cp-410"
    provider.initialize(sid, cwd=str(tmp_path))
    try:
        m1 = _turn(1, mod._now_ms() - 5000, "before purge")
        provider.sync_turn("before purge", "ok", session_id=sid, messages=m1)

        restarted = mod.EverosMemoryProvider()
        restarted.initialize(sid, cwd=str(tmp_path))
        b = len(engine.calls)
        assert restarted.prefetch("Still active before purge", session_id=sid)
        assert not any(p == "/api/v3/sessions" for _, p in _paths(engine.calls[b:]))

        # Purge between prefetch and add_messages
        engine.gone_session_ids.add(sid)
        b_sync = len(engine.calls)
        m2 = m1 + _turn(2, mod._now_ms() + 1000, "after midwrite purge")
        restarted.sync_turn("after midwrite purge", "ok", session_id=sid, messages=m2)
        sync_calls = engine.calls[b_sync:]
        events = [
            (
                c["method"],
                urllib.parse.urlsplit(c["path"]).path,
                c.get("body", {}).get("id") or c.get("body", {}).get("session_id"),
            )
            for c in sync_calls
            if c["method"] == "POST"
            and c["path"] in ("/api/v3/memories/add", "/api/v3/sessions")
        ]
        # Causal order: skipped POST /sessions -> hit 410 on add -> opened -r2 -> retried add on -r2
        assert events == [
            ("POST", "/api/v3/memories/add", sid),
            ("POST", "/api/v3/sessions", f"{sid}-r2"),
            ("POST", "/api/v3/memories/add", f"{sid}-r2"),
        ]
        adds_r2 = [
            c
            for c in sync_calls
            if c["method"] == "POST"
            and c["path"] == "/api/v3/memories/add"
            and c["body"]["session_id"] == f"{sid}-r2"
        ]
        assert len(adds_r2) == 1 and adds_r2[0]["body"]["project_id"] == "proj-hermes"
    finally:
        engine.close()


def test_force_open_bypasses_both_cached_and_embedded_session_shortcuts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    _, provider, engine = _connected(tmp_path, monkeypatch)
    sid = "cp-force-open"
    provider.initialize(sid, cwd=str(tmp_path))
    try:
        assert provider.prefetch("Warm session cache", session_id=sid)
        assert sid in provider._opened_sessions
        _, client, gen = provider._client_with_gen(session_id=sid)
        assert client is not None

        b = len(engine.calls)
        esid, project_id = provider._ensure_session(
            client, sid, expected_gen=gen, force_open=True
        )
        assert (esid, project_id) == (sid, "proj-hermes")
        opens = [
            c
            for c in engine.calls[b:]
            if c["method"] == "POST" and c["path"] == "/api/v3/sessions"
        ]
        assert len(opens) == 1 and opens[0]["body"]["id"] == sid
    finally:
        engine.close()


def test_malformed_embedded_anchors_and_session_fail_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # S3: one bad anchor drops inline anchors for the whole project (no partial match)
    projected = results.identity(
        {
            "subject": {"id": "alice"},
            "projects": [
                {
                    "id": "proj-hermes",
                    "access": "member",
                    "anchors": [
                        {"kind": "path", "value": "/tmp/ok"},
                        {"kind": "path", "value": 123},
                    ],
                }
            ],
        }
    )
    assert "anchors" not in projected["projects"][0]
    assert match_project_anchors(["path=/tmp/ok"], projected["projects"]) is None

    # Allowlist strips unknown wire metadata from embedded anchors, scope, and session
    sanitized = results.identity(
        {
            "subject": {"id": "alice"},
            "projects": [
                {
                    "id": "proj-hermes",
                    "access": "member",
                    "anchors": [
                        {
                            "kind": "path",
                            "value": "/tmp/ok",
                            "provider": "secret",
                        }
                    ],
                }
            ],
            "assistant_scope": {
                "outside_projects": True,
                "project_modes": {},
                "route": "private",
            },
            "session": {
                "status": "ok",
                "id": "s1",
                "project_id": "proj-hermes",
                "mode": "auto",
                "last_seq": 1,
                "gateway": "internal",
            },
        }
    )
    assert sanitized["projects"][0]["anchors"] == [{"kind": "path", "value": "/tmp/ok"}]
    assert sanitized["assistant_scope"] == {
        "outside_projects": True,
        "project_modes": {},
    }
    assert sanitized["session"] == {
        "status": "ok",
        "id": "s1",
        "project_id": "proj-hermes",
        "mode": "auto",
        "last_seq": 1,
    }

    # S3: invalid embedded session project_id fails closed
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    sid = "cp-bad-session"
    provider.initialize(sid, cwd=str(tmp_path))
    try:
        orig_me = mod.Everos2Client.me

        def bad_session_me(self, **kwargs):
            data = orig_me(self, **kwargs)
            return {
                **data,
                "session": {"status": "ok", "id": sid, "project_id": ""},
            }

        monkeypatch.setattr(mod.Everos2Client, "me", bad_session_me)
        assert provider.prefetch("Should block on bad session", session_id=sid) == ""
        assert not engine.only("POST", "/api/v3/memories/search")
    finally:
        engine.close()


def test_status_command_merges_assistant_scope_into_me(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    _, provider, engine = _connected(tmp_path, monkeypatch)
    sid = "cp-status"
    provider.initialize(sid, cwd=str(tmp_path))
    try:
        b = len(engine.calls)
        reply = provider.run_command("status", "", session_id=sid)
        assert "connected" in reply.lower()
        assert "Personal memory outside projects is on." in reply
        assert "failed" not in reply.lower() and "paused" not in reply.lower()
        status_calls = engine.calls[b:]
        me_calls = _me_calls(status_calls)
        assert len(me_calls) == 1
        assert _include_set(me_calls[0]["path"]) == {"assistant_scope"}
        assert not any(
            p == "/api/v3/me/assistant-scope" for _, p in _paths(status_calls)
        )
    finally:
        engine.close()


@pytest.mark.parametrize("restricted", [False, True])
def test_local_folder_preflight_before_recall(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, restricted: bool
) -> None:
    from hermes.assembly import local

    monkeypatch.setenv("HOME", str(tmp_path))
    _, provider, engine = _connected(tmp_path, monkeypatch)
    sid = "local-checkout"
    docs = tmp_path / "bank"
    docs.mkdir()
    engine.missing_session_ids.add(sid)
    engine.recording_check_payload = {"pause": restricted}
    try:
        row = {
            **local.folder(str(docs)),
            "origin": None,
            "children": True,
            "project": "proj-hermes",
        }
        local.links(engine.url, None, "alice", ([], [row]))
        provider.initialize(sid, cwd=str(docs))
        provider.prefetch("What is the release checklist?", session_id=sid)
        checks = engine.only("POST", "/api/v3/me/recording-check")
        assert checks and str(docs) not in json.dumps(checks)
        opens = engine.only("POST", "/api/v3/sessions")
        if restricted:
            assert not opens
            assert not engine.only("POST", "/api/v3/memories/search")
        else:
            assert opens[0]["body"]["project_id"] == "proj-hermes"
            assert not opens[0]["body"].get("anchors")
    finally:
        engine.close()
