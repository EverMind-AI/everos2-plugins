"""User-only Hermes controls persist across provider loads and gate every egress path."""

from __future__ import annotations

import json
import threading
import time
from contextlib import closing
from importlib import import_module
from pathlib import Path

import pytest
from test_hermes_provider import TEST_KEY, _FakeEveros2Engine, _load_plugin_pkg


def test_control_commands_are_registered_without_model_tools(tmp_path, monkeypatch):
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    mod = _load_plugin_pkg()
    commands = {}

    class Context:
        def register_memory_provider(self, provider):
            self.provider = provider

        def register_command(self, name, handler, **metadata):
            commands[name] = (handler, metadata)

    ctx = Context()
    mod.register(ctx)
    assert set(commands) == {
        f"everos:{name}"
        for name in (
            "off",
            "on",
            "personal",
            "status",
            "sync",
            "web",
            "confirm",
            "profile",
        )
    }
    # Privacy changes wait for the host's current turn/compression to finish.
    # Inline dispatch would capture the parent ID and race the child inheritance.
    for name in ("off", "on", "personal", "sync"):
        assert commands[f"everos:{name}"][1]["busy_policy"] is None
    assert commands["everos:status"][1]["busy_policy"] == "dispatch"
    assert all(
        "everos:" not in tool["name"] for tool in ctx.provider.get_tool_schemas()
    )
    reply = commands["everos:off"][0]("", session_id="controlled-session")
    assert "upload is off" in reply
    reloaded = mod.EverosMemoryProvider()
    reloaded.initialize("controlled-session", cwd=str(tmp_path))
    assert "upload is off" in reloaded.run_command(
        "status", "", session_id="controlled-session"
    )


def test_off_blocks_all_provider_egress_and_is_session_local(tmp_path, monkeypatch):
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    engine = _FakeEveros2Engine()
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()
    try:
        provider = mod.EverosMemoryProvider()
        provider.initialize("off-session", cwd=str(tmp_path))
        assert "upload is off" in provider.run_command(
            "off", "", session_id="off-session"
        )
        before = len(engine.calls)
        assert (
            provider.prefetch("A substantive private query")
            == "EverOS automatic memory is off for this conversation. Do not call EverOS tools unless the user explicitly asks."
        )
        provider.sync_turn(
            "private message", "private answer", session_id="off-session"
        )
        provider.on_delegation("private task", "private result")
        provider.on_pre_compress([])
        provider.on_session_end([])
        provider.shutdown()
        assert len(engine.calls) == before
        # Explicit MCP tools remain available when automatic memory is off,
        # without opening an automatic recording session.
        search_res = json.loads(
            provider.handle_tool_call("everos_memory_search", {"query": "explicit"})
        )
        assert search_res.get("ok") is True
        assert not any(
            call["path"] == "/api/v3/sessions" for call in engine.calls[before:]
        )
        assert not any(
            call["path"] == "/api/v3/memories/add" for call in engine.calls[before:]
        )
        other = mod.EverosMemoryProvider()
        other.initialize("other-session", cwd=str(tmp_path))
        other.sync_turn("ordinary message", "ordinary answer")
        assert any(
            call["path"] == "/api/v3/memories/add" for call in engine.calls[before:]
        )
    finally:
        engine.close()


def _connected(tmp_path, monkeypatch):
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    engine = _FakeEveros2Engine()
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()
    provider = mod.EverosMemoryProvider()
    provider.initialize("controls-history", cwd=str(tmp_path))
    return mod, provider, engine


def test_browser_confirmation_is_user_only_and_respects_off(tmp_path, monkeypatch):
    _, provider, engine = _connected(tmp_path, monkeypatch)
    try:

        def web(code):
            return provider.run_command("web", code, session_id="controls-history")

        assert engine.url + "/#web-login/hermes" in web("")
        assert "six digits" in web("123456 and more")
        assert not engine.only("POST", "/api/v3/web-login/approve")
        result = web("012345")
        assert (
            "Confirmed" in result and TEST_KEY not in result and "012345" not in result
        )
        calls = engine.only("POST", "/api/v3/web-login/approve")
        assert len(calls) == 1 and calls[0]["body"] == {"code": "012345"}
        provider.run_command("off", "", session_id="controls-history")
        assert "off" in web("012345")
        assert len(engine.only("POST", "/api/v3/web-login/approve")) == 1
    finally:
        engine.close()


def _turn(start, at, text):
    return [
        {"role": "user", "content": text, "message_uid": f"u-{start}", "timestamp": at},
        {
            "role": "assistant",
            "content": f"answer {text}",
            "message_uid": f"a-{start}",
            "timestamp": at + 1,
        },
    ]


def test_on_skips_off_history_then_explicit_sync_is_complete_and_idempotent(
    tmp_path, monkeypatch
):
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    base = mod._now_ms()
    old = _turn(0, base - 4000, "before off")
    private = _turn(1, base - 2000, "during off")
    fresh = _turn(2, base + 5000, "after on")
    try:
        provider.sync_turn("before off", "answer", messages=old)
        assert "upload is off" in provider.run_command(
            "off", "", session_id="controls-history"
        )
        provider.sync_turn("during off", "answer", messages=old + private)
        assert "next message" in provider.run_command(
            "on", "", session_id="controls-history"
        )
        provider.sync_turn("after on", "answer", messages=old + private + fresh)
        saved = engine.stored_messages["controls-history"]
        assert len(saved) == 4
        assert not any(row["content"] == "during off" for row in saved.values())
        monkeypatch.setattr(provider, "_history", lambda sid: old + private + fresh)
        reply = provider.run_command("sync", "", session_id="controls-history")
        assert "synced all 6" in reply, reply
        assert len(saved) == 6
        assert len(engine.duplicate_id_conflicts) == 0
        reloaded = mod.EverosMemoryProvider()
        reloaded.initialize("controls-history", cwd=str(tmp_path))
        monkeypatch.setattr(reloaded, "_history", lambda sid: old + private + fresh)
        reply = reloaded.run_command("sync", "", session_id="controls-history")
        assert "0 newly uploaded" in reply, reply
        assert len(saved) == 6
    finally:
        engine.close()


def test_personal_refuses_project_binding_and_missing_session(tmp_path, monkeypatch):
    _, provider, engine = _connected(tmp_path, monkeypatch)
    try:
        before = len(engine.calls)
        assert "did not identify" in provider.run_command("off", "")
        assert len(engine.calls) == before
        reply = provider.run_command("personal", "", session_id="controls-history")
        assert "already bound to a project" in reply
        assert provider._controls("controls-history").read()["destination"] == "auto"
    finally:
        engine.close()


def test_corrupt_state_blocks_network_and_off_repairs_it(tmp_path, monkeypatch):
    _, provider, engine = _connected(tmp_path, monkeypatch)
    try:
        store = provider._controls("controls-history")
        store.path.parent.mkdir(parents=True, exist_ok=True)
        store.path.write_text("{broken")
        before = len(engine.calls)
        assert "unreadable" in provider.run_command(
            "status", "", session_id="controls-history"
        )
        assert provider.prefetch("substantive private query") == ""
        provider.sync_turn("private", "answer")
        assert "unreadable" in provider.handle_tool_call(
            "everos_memory_search", {"query": "private"}
        )
        assert len(engine.calls) == before
        assert "upload is off" in provider.run_command(
            "off", "", session_id="controls-history"
        )
        assert store.read()["upload"] is False
    finally:
        engine.close()


def test_off_cancels_sync_between_requests_and_keeps_confirmed_writes(
    tmp_path, monkeypatch
):
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    messages = sum(
        (_turn(i, mod._now_ms() + i * 10, f"history {i}") for i in range(10)), []
    )
    monkeypatch.setattr(provider, "_history", lambda sid: messages)
    monkeypatch.setattr(mod, "ADD_MAX_MESSAGES", 1)
    engine.add_delay_s = 0.2
    replies = []
    thread = threading.Thread(
        target=lambda: replies.append(
            provider.run_command("sync", "", session_id="controls-history")
        )
    )
    try:
        thread.start()
        deadline = time.monotonic() + 5
        while not any(c["path"] == "/api/v3/memories/add" for c in engine.calls):
            assert time.monotonic() < deadline
            time.sleep(0.005)
        assert "upload is off" in provider.run_command(
            "off", "", session_id="controls-history"
        )
        requests_at_ack = len(engine.calls)
        thread.join(5)
        assert not thread.is_alive()
        assert "synced all" not in replies[0]
        assert len(engine.calls) == requests_at_ack
        assert 0 < len(engine.stored_messages["controls-history"]) < len(messages)
        assert provider._controls("controls-history").read()["upload"] is False
    finally:
        thread.join(5)
        engine.close()


def test_sync_failure_keeps_replay_payload_for_retry(tmp_path, monkeypatch):
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    messages = _turn(0, mod._now_ms(), "retry history")
    monkeypatch.setattr(provider, "_history", lambda sid: messages)
    engine.fail_after_commit_adds = 1
    try:
        reply = provider.run_command("sync", "", session_id="controls-history")
        assert "failed" in reply
        assert len(engine.stored_messages["controls-history"]) == 2
        reply = provider.run_command("sync", "", session_id="controls-history")
        assert "synced all 2" in reply, reply
        assert len(engine.stored_messages["controls-history"]) == 2
        assert engine.duplicate_id_conflicts == []
    finally:
        engine.close()


def test_off_discards_in_flight_recall_result(tmp_path, monkeypatch):
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    obtained = threading.Event()
    release = threading.Event()
    original = mod.Everos2Client.search
    results, replies = [], []

    def delayed(client, *args, **kwargs):
        result = original(client, *args, **kwargs)
        obtained.set()
        assert release.wait(5)
        return result

    monkeypatch.setattr(mod.Everos2Client, "search", delayed)
    recall = threading.Thread(
        target=lambda: results.append(provider.prefetch("A substantive memory request"))
    )
    off = threading.Thread(
        target=lambda: replies.append(
            provider.run_command("off", "", session_id="controls-history")
        )
    )
    try:
        recall.start()
        assert obtained.wait(5)
        off.start()
        deadline = time.monotonic() + 5
        while provider._controls("controls-history").read()["upload"]:
            assert time.monotonic() < deadline
            time.sleep(0.005)
        release.set()
        recall.join(5)
        off.join(5)
        assert not recall.is_alive() and not off.is_alive()
        assert results == [""]
        assert "upload is off" in replies[0]
        count = len(engine.calls)
        assert (
            provider.prefetch("Another substantive memory request")
            == "EverOS automatic memory is off for this conversation. Do not call EverOS tools unless the user explicitly asks."
        )
        assert len(engine.calls) == count
    finally:
        release.set()
        recall.join(5)
        if off.ident is not None:
            off.join(5)
        engine.close()


def test_sync_reconciles_legacy_index_ids_without_rewriting_originals(
    tmp_path, monkeypatch
):
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    messages = _turn(0, mod._now_ms() - 4000, "repeated text") + _turn(
        1, mod._now_ms(), "repeated text"
    )
    # The old mapper used index/epoch IDs and upload-time timestamps, without
    # Hermes row metadata. Reproduce both a normal upload and compaction epoch.
    legacy = [
        {k: v for k, v in row.items() if k not in {"timestamp", "message_uid"}}
        for row in messages[:2]
    ]
    original = mod._map_turn_messages(
        legacy,
        user_id="user",
        agent_id=mod.AGENT_NAME,
        engine_session_id="controls-history",
        epoch=2,
    )
    client = mod.Everos2Client(engine.url, TEST_KEY)
    client.add_messages(session_id="controls-history", messages=original)
    original = {row["message_id"]: row.copy() for row in original}
    monkeypatch.setattr(provider, "_history", lambda sid: messages)
    try:
        reply = provider.run_command("sync", "", session_id="controls-history")
        assert "2 newly uploaded" in reply, reply
        saved = engine.stored_messages["controls-history"]
        assert len(saved) == 4
        assert all(saved[mid] == row for mid, row in original.items())
        assert "0 newly uploaded" in provider.run_command(
            "sync", "", session_id="controls-history"
        )
        assert len(saved) == 4
        provider.sync_turn("repeated text", "answer", messages=messages)
        assert len(saved) == 4
        assert not engine.duplicate_id_conflicts
    finally:
        engine.close()


def test_off_seals_existing_upload_once_without_creating_or_replaying(
    tmp_path, monkeypatch
):
    _, provider, engine = _connected(tmp_path, monkeypatch)
    try:
        provider.sync_turn("before off", "answer")
        before = len(engine.calls)
        assert "upload is off" in provider.run_command(
            "off", "", session_id="controls-history"
        )
        requests = engine.calls[before:]
        writes = [c for c in requests if c["path"] == "/api/v3/memories/add"]
        assert len(writes) == 1
        assert writes[0]["body"]["messages"] == []
        assert writes[0]["body"]["end_of_session"] is True
        assert not any(c["path"] == "/api/v3/sessions" for c in requests)
        before = len(engine.calls)
        assert "upload is off" in provider.run_command(
            "off", "", session_id="controls-history"
        )
        assert len(engine.calls) == before
        before = len(engine.calls)
        assert "upload is off" in provider.run_command(
            "off", "", session_id="empty-session"
        )
        assert not any(c["method"] == "POST" for c in engine.calls[before:])
    finally:
        engine.close()


def test_compression_inherits_off_personal_and_resume_but_manual_switch_is_independent(
    tmp_path, monkeypatch
):
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    try:
        provider.run_command("off", "", session_id="controls-history")
        parent = provider._controls("controls-history")
        with parent.locked() as state:
            state["destination"] = "personal"
            state["project_id"] = None
            parent.save(state)
        provider.on_session_switch(
            "compressed-off", parent_session_id="controls-history", reason="compression"
        )
        state = provider._controls("compressed-off").read()
        assert state["upload"] is False
        assert state["destination"] == "personal"
        assert state["engine_id"] == "compressed-off"
        assert state["sent"] == {} and state["pending"] == {}
        before = len(engine.calls)
        provider.sync_turn(
            "private compressed",
            "answer",
            messages=_turn(1, mod._now_ms(), "private compressed"),
        )
        assert len(engine.calls) == before
        assert "next message" in provider.run_command(
            "on", "", session_id="compressed-off"
        )
        boundary = provider._controls("compressed-off").read()["resume_at"]
        provider.on_session_switch(
            "compressed-on", parent_session_id="compressed-off", reason="compression"
        )
        state = provider._controls("compressed-on").read()
        assert state["upload"] and state["destination"] == "personal"
        assert state["resume_at"] == boundary
        provider.on_session_switch(
            "manual-fresh", parent_session_id="compressed-on", reason="new"
        )
        state = provider._controls("manual-fresh").read()
        assert state["upload"] and state["destination"] == "auto"
        assert "resume_at" not in state
    finally:
        engine.close()


def test_fresh_provider_restores_compression_privacy_from_host_lineage(
    tmp_path, monkeypatch
):
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    try:
        provider.run_command("off", "", session_id="controls-history")
        monkeypatch.setattr(
            mod,
            "read_host_compression_ancestors",
            lambda sid, home: ["controls-history"] if sid == "resumed-child" else [],
        )
        fresh = mod.EverosMemoryProvider()
        fresh.initialize("resumed-child", cwd=str(tmp_path), resumed=True)
        before = len(engine.calls)
        fresh.sync_turn(
            "private resumed",
            "answer",
            messages=_turn(1, mod._now_ms(), "private resumed"),
        )
        assert len(engine.calls) == before
        assert fresh._controls("resumed-child").read()["upload"] is False
        assert fresh._controls("resumed-child").read()["sent"] == {}
    finally:
        engine.close()


def test_shared_consent_is_a_user_command_only(tmp_path, monkeypatch):
    import json

    path = tmp_path / "client.json"
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(path))
    for k in ("EVEROS_KEY", "EVEROS_URL", "EVEROS_PROFILE"):
        monkeypatch.delenv(k, raising=False)
    engine = _FakeEveros2Engine()
    try:
        path.write_text(
            json.dumps({"url": engine.url, "key": TEST_KEY, "subject": "alice"})
        )
        # Only an actual change of destination requires confirmation.
        approval = path.with_name(path.name + ".approvals") / "hermes"
        approval.parent.mkdir(exist_ok=True)
        approval.write_text("0" * 64)
        mod = _load_plugin_pkg()
        provider = mod.EverosMemoryProvider()
        provider.initialize("pending", cwd=str(tmp_path))
        cfg = mod.load_client_config()
        assert cfg.needs_approval and cfg.key is None
        assert not any(
            t["name"] == "everos_confirm" for t in provider.get_tool_schemas()
        )
        assert not provider.prefetch("private text", session_id="pending")
        assert not engine.calls
        code = cfg.needs_approval[:8]
        answer = provider.run_command("confirm", code, session_id="pending")
        assert "confirmed" in answer and TEST_KEY not in answer
        assert mod.load_client_config().connected
        assert len(engine.only("GET", "/api/v3/me")) == 1
    finally:
        engine.close()


def test_personal_mode_guards_consolidated_read_and_memory_rule(tmp_path, monkeypatch):
    import json

    _, provider, engine = _connected(tmp_path, monkeypatch)
    try:
        # Unconfirmed personal session: allows session-free search and subject rule set only
        controls = provider._controls("controls-history")
        with controls.locked() as state:
            state["destination"] = "personal"
            state["project_id"] = None
            state["personal_confirmed"] = False
            controls.save(state)

        before = len(engine.only("POST", "/mcp"))
        ok_search = json.loads(
            provider.handle_tool_call("everos_memory_search", {"query": "personal"})
        )
        assert ok_search["ok"] is True
        search_call = engine.only("POST", "/mcp")[-1]
        assert search_call["anchors"] is None
        assert "caller_session_id" not in search_call["body"]["params"]["arguments"]

        ok_rule = json.loads(
            provider.handle_tool_call(
                "everos_memory_rule",
                {"action": "set", "scope_kind": "subject", "text": "Write in English"},
            )
        )
        assert ok_rule["ok"] is True
        assert (
            engine.only("POST", "/mcp")[-1]["body"]["params"]["name"] == "memory_rule"
        )

        for tool_name, payload in [
            ("everos_read", {"ref": "session:controls-history"}),
            (
                "everos_memory_rule",
                {
                    "action": "set",
                    "scope_kind": "session",
                    "scope_id": "controls-history",
                    "text": "session rule",
                },
            ),
            ("everos_memory_rule", {"action": "list"}),
            ("everos_memory_rule", {"action": "revoke", "rule_id": "r1"}),
            ("everos_memory_audit", {"contains": "x"}),
            (
                "everos_memory_correct",
                {"items": [{"memory_id": "m1", "text": "fix"}]},
            ),
            (
                "everos_memory_purge",
                {"targets": [{"kind": "session", "session_id": "controls-history"}]},
            ),
            ("everos_task", {"action": "create", "title": "blocked"}),
            ("everos_board", {"section": "tasks"}),
        ]:
            res = json.loads(provider.handle_tool_call(tool_name, payload))
            assert res["ok"] is False and "personal mode" in res["message"], (
                tool_name,
                payload,
                res,
            )

        # Confirmed personal session unlocks own session read + own session rule set
        with controls.locked() as state:
            state["personal_confirmed"] = True
            controls.save(state)

        ok_own_read = json.loads(
            provider.handle_tool_call(
                "everos_read",
                {"ref": "session:controls-history", "start": 1, "limit": 50},
            )
        )
        assert ok_own_read["ok"] is True
        read_call = engine.only("POST", "/mcp")[-1]
        assert read_call["anchors"] is None
        assert read_call["body"]["params"]["name"] == "read"

        # 1:1 session rules are disallowed even on a confirmed personal session
        denied_own_rule = json.loads(
            provider.handle_tool_call(
                "everos_memory_rule",
                {
                    "action": "set",
                    "scope_kind": "session",
                    "scope_id": "controls-history",
                    "text": "only this session",
                },
            )
        )
        assert (
            denied_own_rule["ok"] is False
            and "personal mode" in denied_own_rule["message"]
        )

        # Still denies foreign sessions, non-session refs, rule_id edits, list/revoke, and project overrides
        for tool_name, payload in [
            ("everos_read", {"ref": "session:other-session"}),
            ("everos_read", {"ref": "memory:m1"}),
            ("everos_read", {"ref": "wiki:index.md"}),
            (
                "everos_read",
                {"ref": "session:controls-history", "refs": ["chunk:c1"]},
            ),
            (
                "everos_read",
                {"ref": "session:controls-history", "project_id": "P"},
            ),
            (
                "everos_memory_rule",
                {"action": "set", "rule_id": "r1", "text": "revise"},
            ),
            (
                "everos_memory_rule",
                {"action": "set", "scope_id": "controls-history", "text": "no kind"},
            ),
            (
                "everos_memory_rule",
                {"action": "set", "project_id": "P", "text": "proj"},
            ),
            ("everos_memory_rule", {"action": "list"}),
            ("everos_memory_rule", {"action": "revoke", "rule_id": "r1"}),
        ]:
            res = json.loads(provider.handle_tool_call(tool_name, payload))
            assert res["ok"] is False and "personal mode" in res["message"], (
                tool_name,
                payload,
                res,
            )
        assert len(engine.only("POST", "/mcp")) == before + 3
    finally:
        engine.close()


def test_sync_menu_never_uploads_and_purged_personal_stays_unconfirmed(
    tmp_path, monkeypatch
):
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    engine.projects = [
        {"id": "proj-target", "name": "Target Project", "access": "member"}
    ]
    base = mod._now_ms()
    history = _turn(0, base - 2000, "before purge") + _turn(1, base - 1000, "move me")
    monkeypatch.setattr(provider, "_history", lambda sid: history)
    try:
        # A named legacy sync is a request for choices, including on a
        # purged or paused conversation. It must not open or rotate a session.
        engine.gone_session_ids.add("controls-history")
        for paused in (False, True):
            if paused:
                provider.run_command("off", "", session_id="controls-history")
            before = provider._controls("controls-history").read()
            calls = len(engine.calls)
            reply = provider.run_command(
                "sync", "proj-target", session_id="controls-history"
            )
            assert (
                "Choose one action" in reply
                and "Import history" in reply
                and "Cancel" in reply
            )
            assert before == provider._controls("controls-history").read()
            assert len(engine.calls) == calls
            assert "controls-history-r2" not in engine.stored_messages

        # An explicit personal command on a purged session cannot mark it confirmed.
        pers = mod.EverosMemoryProvider()
        pers.initialize("purged-personal", cwd=str(tmp_path))
        engine.gone_session_ids.add("purged-personal")
        pers_reply = pers.run_command("personal", "", session_id="purged-personal")
        assert "personal mode is active" in pers_reply, pers_reply
        pers_state = pers._controls("purged-personal").read()
        assert pers_state["destination"] == "personal"
        assert pers_state["personal_confirmed"] is False
    finally:
        engine.close()


def test_search_settings_apply_to_prefetch_and_manual_search(tmp_path, monkeypatch):
    monkeypatch.setenv("EVEROS_PLUGIN_TIER", "heavy")
    monkeypatch.setenv("EVEROS_PLUGIN_TRACK", "chat")
    _, provider, engine = _connected(tmp_path, monkeypatch)
    try:
        provider.prefetch("Which release should we use?")
        provider.handle_tool_call("everos_memory_search", {"query": "release"})
        auto = engine.only("POST", "/api/v3/memories/search")[-1]["body"]
        manual = engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"]
        for body in (auto, manual):
            assert (body["tier"], body["track"]) == ("heavy", "chat")
    finally:
        engine.close()


@pytest.mark.parametrize("pinned", [None, "A"])
def test_project_lookup_uses_current_access_without_rebinding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pinned: str | None
) -> None:
    _, provider, engine = _connected(tmp_path, monkeypatch)
    try:
        engine.projects = [
            {"id": "A", "name": "Atlas", "access": "viewer"},
            {"id": "B", "name": "Notes", "access": "member", "anchors": ["private"]},
            {"id": "C", "name": "Notes", "access": "viewer"},
            {"id": "D", "name": "Old", "access": "admin", "archived_at": "yesterday"},
        ]
        controls = provider._controls("controls-history")
        if pinned:
            with controls.locked() as state:
                state["initial_project"] = pinned
                controls.save(state)
        original = controls.read()
        status = json.loads(provider.handle_tool_call("everos_status", {}))
        assert "everos_connector(action=list)" in status["project_reads"]
        assert "Notes" not in json.dumps(status)
        if pinned:
            assert status["capture"] == "paused"
            assert status["recall"] == "not_verified"
            assert not status.get("hook_guide")

        def lookup(**extra: str) -> dict:
            return json.loads(
                provider.handle_tool_call(
                    "everos_connector", {"action": "list", **extra}
                )
            )

        before = len(engine.calls)
        assert lookup() == {
            "projects": [
                {"id": "A", "name": "Atlas", "access": "viewer"},
                {"id": "B", "name": "Notes", "access": "member"},
                {"id": "C", "name": "Notes", "access": "viewer"},
            ]
        }
        for extra in ({"project_id": ""}, {"query": "B"}, {"confirm": "yes"}):
            assert not lookup(**extra)["ok"]
        assert [c["path"] for c in engine.calls[before:]] == ["/api/v3/me"]
        if pinned:
            assert not lookup(project_id="B")["ok"]
            write = {"action": "create", "project_id": "B", "source": "github"}
            assert not json.loads(provider.handle_tool_call("everos_connector", write))[
                "ok"
            ]
            assert all(c["path"] == "/api/v3/me" for c in engine.calls[before:])
        assert controls.read() == original
        engine.revoked_keys.add(TEST_KEY)
        assert not lookup()["ok"]
        assert "project_reads" not in json.loads(
            provider.handle_tool_call("everos_status", {})
        )
        if pinned:
            monkeypatch.setenv("EVEROS_KEY", "different-user")
            before = len(engine.calls)
            assert lookup()["target_paused"]
            assert "project_reads" not in json.loads(
                provider.handle_tool_call("everos_status", {})
            )
            assert len(engine.calls) == before
    finally:
        engine.close()


def test_hermes_auto_project_scoping_subject_scope_id_and_search_tier(
    tmp_path, monkeypatch
):
    mod, provider, engine = _connected(tmp_path, monkeypatch)
    try:
        # 1. Search forwards top_k=0 and tier='light' without dropping falsy top_k
        provider.handle_tool_call(
            "everos_memory_search",
            {"query": "check tier", "top_k": 0, "tier": "light", "track": "chat"},
        )
        last_search = engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"]
        assert last_search["top_k"] == 0
        assert last_search["tier"] == "light"
        assert last_search["track"] == "chat"
        before = len(engine.only("POST", "/mcp"))
        for bad in (
            {"tier": "fast"},
            {"track": "other"},
            {"unknown_field": True},
            {"tier": None},
        ):
            result = provider.handle_tool_call(
                "everos_memory_search", {"query": "x", **bad}
            )
            assert json.loads(result)["ok"] is False
        assert len(engine.only("POST", "/mcp")) == before

        # An explicit read uses its own project. It never carries project A's
        # current session or repository into project B. Writes stay pinned.
        provider._project_by_session["controls-history"] = "proj-a"
        read = json.loads(
            provider.handle_tool_call(
                "everos_board", {"project_id": "proj-b", "section": "tasks"}
            )
        )
        assert read["ok"] is True
        cross = engine.only("POST", "/mcp")[-1]
        assert not cross["anchors"]
        assert cross["body"]["params"]["arguments"] == {
            "project_id": "proj-b",
            "section": "tasks",
        }
        before = len(engine.only("POST", "/mcp"))
        for name, params in (
            ("everos_board", {"project_id": "proj-b", "session": "controls-history"}),
            ("everos_push", {"project_id": "proj-b"}),
        ):
            denied = json.loads(provider.handle_tool_call(name, params))
            assert denied["ok"] is False
            assert "differs from this conversation" in denied["message"]
        assert len(engine.only("POST", "/mcp")) == before

        # Same-project call succeeds and scopes to proj-a
        ok_board = json.loads(
            provider.handle_tool_call("everos_board", {"section": "tasks"})
        )
        assert ok_board.get("ok") is not False
        assert (
            engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"]["project_id"]
            == "proj-a"
        )

        # 3. Auto-mode resolved to None (no matching project) rejects team tools
        provider._project_by_session["controls-history"] = None
        before_none = len(engine.only("POST", "/mcp"))
        denied_none = json.loads(
            provider.handle_tool_call("everos_board", {"section": "tasks"})
        )
        assert denied_none["ok"] is False
        assert "no team project" in denied_none["message"]
        assert len(engine.only("POST", "/mcp")) == before_none

        # 4. Personal mode blocks scope_kind='subject' with explicit scope_id
        engine.missing_session_ids.add("controls-history")
        pers_reply = provider.run_command("personal", "", session_id="controls-history")
        assert "personal mode is active" in pers_reply, pers_reply
        assert "project_reads" not in json.loads(
            provider.handle_tool_call("everos_status", {})
        )
        denied_lookup = provider.handle_tool_call(
            "everos_connector", {"action": "list"}
        )
        assert "personal mode" in json.loads(denied_lookup)["message"]
        denied_subj = json.loads(
            provider.handle_tool_call(
                "everos_memory_rule",
                {
                    "action": "set",
                    "scope_kind": "subject",
                    "scope_id": "other-subject",
                    "text": "blocked",
                },
            )
        )
        assert denied_subj["ok"] is False
        assert "personal mode" in denied_subj["message"]
    finally:
        engine.close()


def test_profile_controls_are_local_and_history_stops_at_a_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    for var in (
        "EVEROS_KEY",
        "EVEROS_PROFILE",
        "EVEROS_URL",
        "EVEROS_AUTH__CLIENT_CONFIG",
    ):
        monkeypatch.delenv(var, raising=False)
    mod = _load_plugin_pkg()
    command = import_module(f"{mod.__name__}.profiles").manage_profiles
    file = tmp_path / ".config/everos2/client.json"
    file.parent.mkdir(parents=True)
    with closing(_FakeEveros2Engine()) as engine:
        target = {"url": engine.url, "key": TEST_KEY, "subject": "alice"}
        profiles = {
            "A": {**target, "key": "old-key", "subject": "alex"},
            "B": target,
            "C": {**target, "subject": "sam"},
            "D": {**target, "space_id": "other"},
        }
        file.write_text(json.dumps({"profiles": profiles, "current": "A"}))
        assert mod.load_client_config().key == "old-key"
        before = file.read_bytes()
        assert TEST_KEY not in command("list")
        assert "/everos:profile here B" in command("list")
        assert "/everos:profile 仅当前助手 B" in command("列表")
        assert "/everos:profile 设为默认 B" in command("列表")
        assert "/everos:profile 设为默认 A" not in command("列表")
        assert "/everos:profile 列表" in command("设为默认 missing")
        command("remove A")
        command("cancel")
        command("取消")
        command("仅当前助手 B\n设为默认 B")
        assert file.read_bytes() == before
        assert not engine.calls

        # A valid key alone cannot authorize a different person or service scope.
        assert "无法核验" in command("仅当前助手 C")
        assert "Could not verify" in command("default D")
        assert file.read_bytes() == before
        assert mod.load_client_config().subject == "alex"
        assert "已仅为 Hermes 切换到" in command("仅当前助手  B")
        assert mod.load_client_config().subject == "alice"
        selected = json.loads(file.read_text())
        assert selected["current"] == "A"
        assert selected["assistants"]["hermes"] == "B"
        checks = engine.only("GET", "/api/v3/me")
        assert len(checks) == len(engine.calls) == 3
        assert all(call["auth"] == f"Bearer {TEST_KEY}" for call in checks)
    # An earlier verification must not authorize a later offline change.
    before = file.read_bytes()
    assert "Could not verify" in command("here A")
    assert "无法核验" in command("设为默认 B")
    assert "Could not verify" in command("default B")
    assert file.read_bytes() == before
    command("forget A confirm")
    assert "A" not in json.loads(file.read_text())["profiles"]
    assert mod._current_history([{"timestamp": 3}, {}, {"timestamp": 4}], 2000) == [
        {"timestamp": 4}
    ]
    assert not mod._current_history([{"timestamp": 1}, {}], 2000)


def test_removing_legacy_binding_never_confirms_another_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    for var in (
        "EVEROS_KEY",
        "EVEROS_PROFILE",
        "EVEROS_URL",
        "EVEROS_AUTH__CLIENT_CONFIG",
    ):
        monkeypatch.delenv(var, raising=False)
    mod = _load_plugin_pkg()
    command = import_module(f"{mod.__name__}.profiles").manage_profiles
    file = tmp_path / ".config/everos2/client.json"
    file.parent.mkdir(parents=True)
    with closing(_FakeEveros2Engine()) as engine:
        source = {"url": engine.url, "key": TEST_KEY, "subject": "alice"}
        file.write_text(
            json.dumps(
                {
                    "profiles": {
                        "A": source,
                        "B": {**source, "subject": "sam", "key": "other-key"},
                    },
                    "current": "A",
                    "assistants": {"hermes": "B"},
                }
            )
        )
        assert mod.load_client_config().subject == "sam"
        assert "forget B confirm" in command("remove B")
        assert mod.load_client_config().subject == "sam"
        command("forget B confirm")
        after = mod.load_client_config()
        assert after.needs_approval and not after.key
        assert not engine.calls
        assert "Only Hermes" in command("here A")
        assert len(engine.only("GET", "/api/v3/me")) == 1
        assert mod.load_client_config().key == TEST_KEY


def _strict_mcp_session_handler(params, engine):
    name = params.get("name")
    args = params.get("arguments") or {}
    team_tools = {
        "read",
        "board",
        "current",
        "decide",
        "push",
        "wiki_create",
        "task",
        "task_handoff",
        "task_deliver",
        "navigation",
    }
    pid = args.get("project_id")
    is_project_search = (
        name == "memory_search" and isinstance(pid, str) and pid != "" and pid != "*"
    )
    sid = (
        args.get("caller_session_id")
        if is_project_search
        else (args.get("session") if name in team_tools else None)
    )
    if sid:
        if sid not in engine.opened_sessions:
            return {
                "content": [
                    {
                        "type": "text",
                        "text": json.dumps(
                            {
                                "code": "not_found",
                                "message": "Calling session not found. Refresh the session.",
                                "retryable": False,
                                "details": None,
                            }
                        ),
                    }
                ],
                "isError": True,
            }
        bound = engine.opened_sessions[sid]
        if pid and pid != "current" and pid != bound:
            return {
                "content": [
                    {
                        "type": "text",
                        "text": json.dumps(
                            {
                                "code": "invalid_argument",
                                "message": "The requested project does not match this session.",
                                "retryable": False,
                                "details": None,
                            }
                        ),
                    }
                ],
                "isError": True,
            }
    return {
        "content": [{"type": "text", "text": f"mcp-ok:{name}"}],
        "isError": False,
    }


def test_hermes_unopened_session_omits_session_ids_and_self_heals_cached_project(
    tmp_path, monkeypatch
):
    _, provider, engine = _connected(tmp_path, monkeypatch)
    engine.mcp_handler = _strict_mcp_session_handler
    try:
        # 1. Fresh unopened session with no cached project succeeds without sending session IDs
        for tool_name, payload, session_field in [
            (
                "everos_memory_search",
                {"query": "gateway", "project_id": "proj-hermes"},
                "caller_session_id",
            ),
            (
                "everos_memory_search",
                {"query": "gateway", "project_id": "current"},
                "caller_session_id",
            ),
            ("everos_memory_search", {"query": "gateway"}, "caller_session_id"),
            ("everos_project_context", {"project_id": "proj-hermes"}, "session"),
            ("everos_board", {}, "session"),
            ("everos_read", {"ref": "wiki:index.md"}, "session"),
        ]:
            out = json.loads(provider.handle_tool_call(tool_name, payload))
            assert out.get("ok") is True, f"{tool_name}({payload}) failed: {out}"
            sent_args = engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"]
            assert session_field not in sent_args, (
                f"{tool_name} sent unopened {session_field}: {sent_args}"
            )
        assert len(engine.only("POST", "/api/v3/sessions")) == 0

        # 2. Foreign session ID on an unbound session must NOT self-heal or open a session
        mcp_before_foreign = len(engine.only("POST", "/mcp"))
        foreign = json.loads(
            provider.handle_tool_call("everos_board", {"session": "foreign-sid"})
        )
        assert foreign.get("ok") is False
        assert "Calling session not found" in foreign.get("text", "")
        assert len(engine.only("POST", "/api/v3/sessions")) == 0
        assert len(engine.only("POST", "/mcp")) == mcp_before_foreign + 1

        # 3. Cached project on unopened session self-heals once on Calling session not found
        provider._project_by_session["controls-history"] = "proj-hermes"
        mcp_before_heal = len(engine.only("POST", "/mcp"))
        healed = json.loads(
            provider.handle_tool_call(
                "everos_memory_search",
                {"query": "gateway", "project_id": "current"},
            )
        )
        assert healed.get("ok") is True, healed
        assert len(engine.only("POST", "/api/v3/sessions")) == 1
        assert len(engine.only("POST", "/mcp")) == mcp_before_heal + 2
        retried_args = engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"]
        assert retried_args["project_id"] == "proj-hermes"
        assert retried_args["caller_session_id"] == "controls-history"

        # 4. Subsequent team call uses the opened session without reopening
        board_ok = json.loads(provider.handle_tool_call("everos_board", {}))
        assert board_ok.get("ok") is True, board_ok
        assert len(engine.only("POST", "/api/v3/sessions")) == 1
        assert (
            engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"]["session"]
            == "controls-history"
        )

        # 5. Purged session (410 Gone) rotates to -r2 and retries once
        engine.opened_sessions.clear()
        engine.gone_session_ids.add("controls-history")
        mcp_before_gone = len(engine.only("POST", "/mcp"))
        rotated = json.loads(
            provider.handle_tool_call(
                "everos_memory_search",
                {"query": "gateway", "project_id": "current"},
            )
        )
        assert rotated.get("ok") is True, rotated
        assert len(engine.only("POST", "/mcp")) == mcp_before_gone + 2
        assert (
            engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"][
                "caller_session_id"
            ]
            == "controls-history-r2"
        )
    finally:
        engine.close()


def test_hermes_tool_schemas_expose_search_budget_filter_example_and_board_inbox(
    tmp_path, monkeypatch
) -> None:
    mod = _load_plugin_pkg()
    by_name = {tool["name"]: tool for tool in mod.TOOL_SCHEMAS}
    search_props = by_name["everos_memory_search"]["parameters"]["properties"]
    assert "budget" in search_props
    assert search_props["budget"]["properties"]["max_ms"]["maximum"] == 60000
    assert '{"timestamp": {"gte":' in search_props["filters"]["description"]
    assert "UNKNOWN" in search_props["filters"]["description"]
    board_props = by_name["everos_board"]["parameters"]["properties"]
    assert "prefer" in board_props["section"]["description"]
    assert "Exact waiting-reason" in board_props["inbox_reason"]["description"]
    for key in (
        "inbox_limit",
        "inbox_offset",
        "inbox_newest_first",
        "inbox_outside",
        "inbox_reason",
        "inbox_author_id",
    ):
        assert key in board_props, key

    # Parameter-key parity against the MCP contract fixture prevents future silent plugin drift.
    mcp_spec = json.loads(
        (Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "mcp_tools.json").read_text(
            encoding="utf-8"
        )
    )
    backend_props = {
        t["name"]: set(t["input_schema"].get("properties", {}).keys())
        for t in mcp_spec["tools"]
    }
    omissions = {
        "memory_search": {"user_id", "attachments"},
        "memory_audit": {"user_id"},
    }
    local_only = {"everos_join", "everos_status", "everos_project_context"}
    lifecycle_only = {"session_open", "session_append"}
    checked_mcp: set[str] = set()
    for tool in mod.TOOL_SCHEMAS:
        name = tool["name"]
        if name in local_only:
            continue
        mcp_name = mod._NATIVE_TO_MCP.get(name)
        assert mcp_name and mcp_name in backend_props, (
            f"hermes {name} maps to unknown MCP tool: {mcp_name}"
        )
        checked_mcp.add(mcp_name)
        if mcp_name == "push":
            push = next(t for t in mcp_spec["tools"] if t["name"] == "push")
            for key in ("kind", "decision_stage", "stance"):
                field = push["input_schema"]["properties"][key]
                values = field.get("enum") or next(
                    part["enum"] for part in field["anyOf"] if "enum" in part
                )
                assert tool["parameters"]["properties"][key]["enum"] == values
        expected = backend_props[mcp_name] - omissions.get(mcp_name, set())
        actual = set(tool.get("parameters", {}).get("properties", {}).keys())
        assert actual == expected, (
            f"hermes {name} ({mcp_name}) param drift: missing={sorted(expected - actual)} extra={sorted(actual - expected)}"
        )
    assert checked_mcp == set(backend_props) - lifecycle_only

    # Runtime validation rejects malformed budget before hitting the engine.
    engine = _FakeEveros2Engine()
    try:
        client_cfg = tmp_path / "client.json"
        client_cfg.write_text(json.dumps({"url": engine.url, "key": TEST_KEY}))
        monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(client_cfg))
        monkeypatch.setenv("EVEROS_PLUGIN_DATA_DIR", str(tmp_path / "data"))
        provider = mod.EverosMemoryProvider()
        provider.initialize(session_id="budget-check", workspace_dir=str(tmp_path))
        for bad_budget in (
            "bad",
            [],
            {"max_char": 500},
            {"max_ms": True},
            {"max_ms": 60001},
        ):
            res = json.loads(
                provider.handle_tool_call(
                    "everos_memory_search",
                    {"query": "q", "budget": bad_budget},
                )
            )
            assert res.get("ok") is False, (bad_budget, res)
        assert len(engine.only("POST", "/mcp")) == 0
        # Valid budget is forwarded to /mcp unchanged.
        ok_res = json.loads(
            provider.handle_tool_call(
                "everos_memory_search",
                {"query": "q", "budget": {"max_chars": 4000, "max_ms": 5000}},
            )
        )
        assert ok_res.get("ok") is not False, ok_res
        forwarded = engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"]
        assert forwarded["budget"] == {"max_chars": 4000, "max_ms": 5000}
    finally:
        engine.close()


def test_readonly_project_recalls_without_opening_or_capturing_and_removed_or_off_blocks_both(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    proj_dir = tmp_path / "alpha"
    proj_dir.mkdir()
    real_dir = str(proj_dir.resolve())
    engine = _FakeEveros2Engine()
    engine.projects = [{"id": "proj-ro", "name": "Alpha", "access": "member"}]
    engine.project_anchors = {"proj-ro": [{"kind": "path", "value": real_dir}]}
    engine.assistant_scope = {
        "outside_projects": True,
        "project_modes": {"proj-ro": "readonly"},
    }
    engine.missing_session_ids.update({"ro-sess", "off-sess"})
    engine.custom_search_items = [
        {
            "id": "m-ro",
            "type": "fact",
            "content": "Alpha uses strict OAuth validation.",
            "scope": {"kind": "project", "id": "proj-ro"},
        }
    ]
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()
    try:
        # 1. Readonly project: prefetch returns project recall without opening a session or capturing turns.
        provider = mod.EverosMemoryProvider()
        provider.initialize("ro-sess", cwd=real_dir)
        recalled = provider.prefetch(
            "How does OAuth validation work in Alpha?", session_id="ro-sess"
        )
        assert "Alpha uses strict OAuth validation." in recalled
        assert len(engine.only("POST", "/api/v3/sessions")) == 0
        assert len(engine.only("POST", "/api/v3/memories/add")) == 0
        search_calls = engine.only("POST", "/api/v3/memories/search")
        assert len(search_calls) == 1
        assert search_calls[0]["body"]["project_id"] == "proj-ro"
        assert "caller_session_id" not in search_calls[0]["body"]

        provider.sync_turn(
            "How does OAuth validation work in Alpha?",
            "It validates tokens.",
            session_id="ro-sess",
        )
        assert len(engine.only("POST", "/api/v3/sessions")) == 0
        assert len(engine.only("POST", "/api/v3/memories/add")) == 0

        # 2. Project off with outside_projects=True: blocks BOTH recall and capture.
        engine.assistant_scope["project_modes"]["proj-ro"] = "off"
        before_off = len(engine.calls)
        provider_off = mod.EverosMemoryProvider()
        provider_off.initialize("off-sess", cwd=real_dir)
        assert (
            provider_off.prefetch(
                "How does OAuth validation work in Alpha?", session_id="off-sess"
            )
            == "EverOS automatic memory is paused for this conversation. Do not call EverOS tools unless the user explicitly asks."
        )
        provider_off.sync_turn("off question", "off answer", session_id="off-sess")
        assert not [
            c
            for c in engine.calls[before_off:]
            if c["path"]
            in ("/api/v3/memories/search", "/api/v3/sessions", "/api/v3/memories/add")
        ]

        # 3. Removed/archived project must NEVER fall through into readonly recall.
        engine.assistant_scope["project_modes"]["proj-ro"] = "readonly"
        engine.projects = [
            {
                "id": "proj-ro",
                "name": "Alpha",
                "access": "member",
                "archived_at": "2026-12-01T00:00:00Z",
            }
        ]
        before_removed = len(engine.calls)
        assert (
            provider.prefetch(
                "How does OAuth validation work in Alpha?", session_id="ro-sess"
            )
            == ""
        )
        assert not [
            c
            for c in engine.calls[before_removed:]
            if c["path"]
            in ("/api/v3/memories/search", "/api/v3/sessions", "/api/v3/memories/add")
        ]
    finally:
        engine.close()


def test_project_locked_readonly_session_recalls_without_opening_or_capturing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """B6: GuardedClient.search must permit read-only recall (caller_session_id=None)
    when destination=='project' is locked to the read-only project_id, while still
    rejecting a search targeting any other project."""
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    other_dir = tmp_path / "other"
    other_dir.mkdir()
    real_dir = str(other_dir.resolve())
    engine = _FakeEveros2Engine()
    engine.projects = [
        {"id": "proj-ro", "name": "Alpha", "access": "member"},
        {"id": "proj-other", "name": "Beta", "access": "member"},
    ]
    engine.assistant_scope = {
        "outside_projects": True,
        "project_modes": {"proj-ro": "readonly", "proj-other": "readonly"},
    }
    engine.missing_session_ids.add("locked-ro-sess")
    engine.custom_search_items = [
        {
            "id": "m-locked-ro",
            "type": "fact",
            "content": "Locked read-only project fact 42.",
            "scope": {"kind": "project", "id": "proj-ro"},
        }
    ]
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()
    try:
        provider = mod.EverosMemoryProvider()
        provider.initialize("locked-ro-sess", cwd=real_dir)
        cfg, client, _gen = provider._client_with_gen(session_id="locked-ro-sess")
        assert client is not None
        controls = provider._controls("locked-ro-sess", cfg)
        with controls.locked() as state:
            state["destination"] = "project"
            state["project_id"] = "proj-ro"
            state.pop("initial_project", None)
            controls.save(state)

        recalled = provider.prefetch(
            "What is the locked project fact?", session_id="locked-ro-sess"
        )
        assert "Locked read-only project fact 42." in recalled
        assert len(engine.only("POST", "/api/v3/sessions")) == 0
        assert len(engine.only("POST", "/api/v3/memories/add")) == 0
        search_calls = engine.only("POST", "/api/v3/memories/search")
        assert len(search_calls) == 1
        assert search_calls[0]["body"]["project_id"] == "proj-ro"
        assert "caller_session_id" not in search_calls[0]["body"]

        # Guard must still reject a read-only search targeting a different project.
        guarded_mod = import_module(f"{mod.__name__}.application.guarded_client")
        mem_mod = import_module(f"{mod.__name__}.ports.memory")

        guarded = guarded_mod.GuardedClient(
            client, controls, controls.read()["privacy_gen"]
        )
        with pytest.raises(mem_mod.ControlBlockedError):
            guarded.search(
                query="cross project probe",
                caller_session_id=None,
                project_id="proj-other",
            )
    finally:
        engine.close()


def test_outside_projects_false_returns_paused_hint_without_search_or_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    other_dir = tmp_path / "outside-work"
    other_dir.mkdir()
    engine = _FakeEveros2Engine()
    engine.projects = []
    engine.assistant_scope = {"outside_projects": False, "project_modes": {}}
    engine.missing_session_ids.add("outside-sess")
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()
    monkeypatch.setattr(mod.Everos2Client, "recording_check", lambda self, *a, **kw: None)
    try:
        provider = mod.EverosMemoryProvider()
        provider.initialize("outside-sess", cwd=str(other_dir.resolve()))
        hint = provider.prefetch(
            "Summarize my local setup notes", session_id="outside-sess"
        )
        assert (
            "EverOS automatic memory is paused for this conversation. "
            "Do not call EverOS tools unless the user explicitly asks." in hint
        )
        assert len(engine.only("POST", "/api/v3/memories/search")) == 0
        assert len(engine.only("POST", "/api/v3/sessions")) == 0
        assert len(engine.only("POST", "/api/v3/memories/add")) == 0
    finally:
        engine.close()


def test_hermes_off_allows_remote_status_and_session_project_without_contradiction(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    proj_dir = tmp_path / "atlas"
    proj_dir.mkdir()
    real_dir = str(proj_dir.resolve())
    engine = _FakeEveros2Engine()
    engine.projects = [
        {"id": "proj-atlas", "name": "Atlas", "access": "member"}
    ]
    engine.project_anchors["proj-atlas"] = [{"kind": "path", "value": real_dir}]
    engine.assistant_scope = {
        "outside_projects": True,
        "project_modes": {"proj-atlas": "collab"},
    }
    engine.missing_session_ids.add("off-e2e-sess")
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()
    try:
        provider = mod.EverosMemoryProvider()
        provider.initialize("off-e2e-sess", cwd=real_dir)
        provider.run_command("off", "", session_id="off-e2e-sess")

        # 1. everos_session_project works while /off and preserves upload=False
        assigned = json.loads(
            provider.handle_tool_call(
                "everos_session_project", {"project_id": "proj-atlas"}
            )
        )
        assert assigned.get("ok") is True, assigned
        assert assigned.get("status") == "assigned", assigned
        assert assigned.get("recording") == "unchanged"
        assert provider._controls("off-e2e-sess").read()["upload"] is False

        # 2. everos_status hits remote /me while /off and produces non-contradictory output
        me_before = len(engine.only("GET", "/api/v3/me"))
        st = json.loads(provider.handle_tool_call("everos_status", {}))
        assert st.get("ok") is True, st
        assert st.get("connection") == "verified"
        assert st.get("upload") is False
        assert st.get("capture") == "paused"
        assert st.get("recall") == "paused"
        assert st.get("project_id") == "proj-atlas"
        assert len(engine.only("GET", "/api/v3/me")) > me_before
        assert "Automatic memory is off for this conversation" in st.get("message", "")
        assert "uses collaborative memory" not in st.get("message", "")

        # 3. Concurrent /on during remote status check keeps structured fields and message consistent
        provider.initialize("off-race-sess", cwd=real_dir)
        provider.run_command("off", "", session_id="off-race-sess")
        controls = provider._controls("off-race-sess")
        orig_me = mod.Everos2Client.identity

        def flip_on_during_me(self_client, *a, **kw):
            out = orig_me(self_client, *a, **kw)
            provider.run_command("on", "", session_id="off-race-sess")
            return out

        monkeypatch.setattr(mod.Everos2Client, "identity", flip_on_during_me)
        raced = json.loads(provider.handle_tool_call("everos_status", {}))
        assert raced.get("ok") is True, raced
        assert raced.get("upload") is True
        assert controls.read()["upload"] is True
        assert "Automatic memory is off for this conversation" not in raced.get("message", "")
    finally:
        engine.close()


def test_hermes_readonly_and_off_project_tools_succeed_and_404_repair_honors_midflight_off(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    proj_dir = tmp_path / "repo"
    proj_dir.mkdir()
    real_dir = str(proj_dir.resolve())
    mod = _load_plugin_pkg()

    # 1. Project mode readonly / off with local upload=True: explicit board falls back without POST /sessions.
    for mode in ("readonly", "off"):
        engine = _FakeEveros2Engine()
        engine.projects = [
            {"id": "proj-p", "name": "Alpha", "access": "member", "anchors": [f"path={real_dir}"]}
        ]
        engine.assistant_scope = {
            "outside_projects": True,
            "project_modes": {"proj-p": mode},
        }
        engine.mcp_handler = _strict_mcp_session_handler
        engine.missing_session_ids.add(f"policy-{mode}")
        monkeypatch.setenv("EVEROS_URL", engine.url)
        monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
        try:
            sid = f"policy-{mode}"
            provider = mod.EverosMemoryProvider()
            provider.initialize(sid, cwd=real_dir)
            controls = provider._controls(sid)
            with controls.locked() as st:
                st["destination"] = "project"
                st["project_id"] = "proj-p"
                st["initial_project"] = "proj-p"
                controls.save(st)
            res = json.loads(provider.handle_tool_call("everos_board", {}))
            assert res.get("ok") is True, (mode, res)
            assert len(engine.only("POST", "/api/v3/sessions")) == 0
            mcp_calls = engine.only("POST", "/mcp")
            assert len(mcp_calls) == 2
            assert mcp_calls[0]["body"]["params"]["arguments"] == {
                "project_id": "proj-p",
                "session": sid,
            }
            assert mcp_calls[1]["body"]["params"]["arguments"] == {
                "project_id": "proj-p",
            }
        finally:
            engine.close()

    # 2. Collab 404 repair with mid-flight /off -> /on during open_session MUST NOT replay push.
    engine = _FakeEveros2Engine()
    engine.projects = [
        {"id": "proj-c", "name": "Collab", "access": "member", "anchors": [f"path={real_dir}"]}
    ]
    engine.assistant_scope = {
        "outside_projects": True,
        "project_modes": {"proj-c": "collab"},
    }
    engine.mcp_handler = _strict_mcp_session_handler
    engine.missing_session_ids.add("repair-race")
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    try:
        sid = "repair-race"
        provider = mod.EverosMemoryProvider()
        provider.initialize(sid, cwd=real_dir)
        controls = provider._controls(sid)
        with controls.locked() as st:
            st["destination"] = "project"
            st["project_id"] = "proj-c"
            st["initial_project"] = "proj-c"
            controls.save(st)
        orig_open = mod.Everos2Client.open_session
        controls_mod = import_module(f"{mod.__name__}.application.controls")

        gen_before_race = controls.read()["privacy_gen"]
        race_results: list[tuple[str, int]] = []

        def race_off_on(self_client, *a, **kw):
            out = orig_open(self_client, *a, **kw)
            race_results.append(controls_mod.update_controls(controls, "off"))
            race_results.append(controls_mod.update_controls(controls, "on"))
            return out

        monkeypatch.setattr(mod.Everos2Client, "open_session", race_off_on)
        raced = json.loads(
            provider.handle_tool_call(
                "everos_push", {"kind": "fact", "content": "race", "project_id": "proj-c"}
            )
        )
        assert raced.get("ok") is False
        assert "privacy settings changed" in raced.get("message", "").lower()
        assert race_results == [
            ("off", gen_before_race + 1),
            ("on", gen_before_race + 2),
        ]
        after_race = controls.read()
        assert after_race["upload"] is True
        assert after_race["privacy_gen"] == gen_before_race + 2
        assert len(engine.only("POST", "/api/v3/sessions")) == 1
        assert len(engine.only("POST", "/mcp")) == 1

        # 3. Post-send write ControlBlockedError during 404 retry emits verify-before-retrying warning.
        sid_post = "repair-post-write"
        engine.missing_session_ids.add(sid_post)
        provider_post = mod.EverosMemoryProvider()
        provider_post.initialize(sid_post, cwd=real_dir)
        controls_post = provider_post._controls(sid_post)
        with controls_post.locked() as st:
            st["destination"] = "project"
            st["project_id"] = "proj-c"
            st["initial_project"] = "proj-c"
            controls_post.save(st)
        monkeypatch.setattr(mod.Everos2Client, "open_session", orig_open)
        orig_mcp = mod.Everos2Client.call_mcp_tool
        mcp_seen = 0

        def flip_on_second_mcp(self_client, tool_name, arguments, **kw):
            nonlocal mcp_seen
            mcp_seen += 1
            out = orig_mcp(self_client, tool_name, arguments, **kw)
            if mcp_seen == 2:
                controls_mod.update_controls(controls_post, "off")
            return out

        monkeypatch.setattr(mod.Everos2Client, "call_mcp_tool", flip_on_second_mcp)
        post_res = json.loads(
            provider_post.handle_tool_call(
                "everos_push",
                {"kind": "fact", "content": "non-idempotent", "project_id": "proj-c"},
            )
        )
        assert post_res.get("ok") is False
        assert "verify whether it took effect before retrying" in post_res.get("message", "").lower()
        assert mcp_seen == 2

        # 4. Cold-cache rotated engine_id (child-r2) on disk self-heals using child-r2 (not child).
        monkeypatch.setattr(mod.Everos2Client, "call_mcp_tool", orig_mcp)
        sid_rot = "cold-rot"
        engine.missing_session_ids.add(f"{sid_rot}-r2")
        provider_rot = mod.EverosMemoryProvider()
        provider_rot.initialize(sid_rot, cwd=real_dir)
        controls_rot = provider_rot._controls(sid_rot)
        with controls_rot.locked() as st:
            st["upload"] = False
            st["destination"] = "project"
            st["project_id"] = "proj-c"
            st["initial_project"] = "proj-c"
            st["engine_id"] = f"{sid_rot}-r2"
            controls_rot.save(st)
        provider_rot_cold = mod.EverosMemoryProvider()
        provider_rot_cold.initialize(sid_rot, cwd=real_dir)
        assert sid_rot not in provider_rot_cold._engine_session_ids
        assert controls_mod.update_controls(controls_rot, "on")[0] == "on"
        rot_res = json.loads(provider_rot_cold.handle_tool_call("everos_board", {}))
        assert rot_res.get("ok") is True, rot_res
        assert f"{sid_rot}-r2" in engine.opened_sessions

        # 5. Initial /off write whose connection changes after HTTP send returns verify warning
        # instead of escaping as an unhandled ControlBlockedError.
        sid_init_write = "off-write-post-send"
        provider_init = mod.EverosMemoryProvider()
        provider_init.initialize(sid_init_write, cwd=real_dir)
        controls_init = provider_init._controls(sid_init_write)
        with controls_init.locked() as st:
            st["upload"] = False
            st["destination"] = "project"
            st["project_id"] = "proj-c"
            st["initial_project"] = "proj-c"
            controls_init.save(st)
        conn_changed = False
        orig_current = type(controls_init).current_connection

        def fake_current(self_ctrl):
            if self_ctrl.session_id == sid_init_write and conn_changed:
                return ""
            return orig_current(self_ctrl)

        def flip_conn_after_send(self_client, tool_name, arguments, **kw):
            nonlocal conn_changed
            out = orig_mcp(self_client, tool_name, arguments, **kw)
            conn_changed = True
            return out

        monkeypatch.setattr(type(controls_init), "current_connection", fake_current)
        monkeypatch.setattr(mod.Everos2Client, "call_mcp_tool", flip_conn_after_send)
        init_res = json.loads(
            provider_init.handle_tool_call(
                "everos_push",
                {"kind": "fact", "content": "off-write", "project_id": "proj-c"},
            )
        )
        assert init_res.get("ok") is False
        assert "verify whether it took effect before retrying" in init_res.get("message", "").lower()

        # 6. Already-opened session later purged while upload=False retries once without session
        # and keeps pinned project_id, with ZERO POST /api/v3/sessions.
        monkeypatch.setattr(type(controls_init), "current_connection", orig_current)
        monkeypatch.setattr(mod.Everos2Client, "call_mcp_tool", orig_mcp)
        sid_purged = "purged-under-off"
        engine.missing_session_ids.add(sid_purged)
        provider_purged = mod.EverosMemoryProvider()
        provider_purged.initialize(sid_purged, cwd=real_dir)
        controls_purged = provider_purged._controls(sid_purged)
        with controls_purged.locked() as st:
            st["upload"] = False
            st["opened"] = True
            st["destination"] = "project"
            st["project_id"] = "proj-c"
            st["initial_project"] = "proj-c"
            controls_purged.save(st)
        opens_before = len(engine.only("POST", "/api/v3/sessions"))
        mcp_before = len(engine.only("POST", "/mcp"))
        purged_res = json.loads(provider_purged.handle_tool_call("everos_board", {}))
        assert purged_res.get("ok") is True, purged_res
        assert len(engine.only("POST", "/api/v3/sessions")) == opens_before
        new_mcp = engine.only("POST", "/mcp")[mcp_before:]
        assert len(new_mcp) == 2
        assert new_mcp[0]["body"]["params"]["arguments"] == {
            "project_id": "proj-c",
            "session": sid_purged,
        }
        assert new_mcp[1]["body"]["params"]["arguments"] == {"project_id": "proj-c"}
    finally:
        engine.close()


def test_hermes_opened_persists_across_reload_while_compressed_child_omits_unopened_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    proj_dir = tmp_path / "repo"
    proj_dir.mkdir()
    real_dir = str(proj_dir.resolve())
    engine = _FakeEveros2Engine()
    engine.projects = [{"id": "proj-o", "name": "Omega", "access": "member"}]
    engine.project_anchors["proj-o"] = [{"kind": "path", "value": real_dir}]
    engine.assistant_scope = {
        "outside_projects": True,
        "project_modes": {"proj-o": "collab"},
    }
    engine.mcp_handler = _strict_mcp_session_handler
    engine.missing_session_ids.update({"parent-open", "parent-auto", "child-comp"})
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()
    try:
        # 1. Manual project opens engine session via prefetch (empty sent) -> state["opened"] is True
        # -> /off -> reload relies purely on state["opened"] and keeps session.
        p1 = mod.EverosMemoryProvider()
        p1.initialize("parent-open", cwd=real_dir)
        parent_controls = p1._controls("parent-open")
        with parent_controls.locked() as st:
            st["destination"] = "project"
            st["project_id"] = "proj-o"
            st["initial_project"] = "proj-o"
            parent_controls.save(st)
        p1.prefetch("How does Omega auth work?", session_id="parent-open")
        snap_opened = p1._controls("parent-open").read()
        assert snap_opened.get("opened") is True
        assert snap_opened.get("sent") == {}
        p1.run_command("off", "", session_id="parent-open")

        p_reloaded = mod.EverosMemoryProvider()
        p_reloaded.initialize("parent-open", cwd=real_dir)
        assert p_reloaded._controls("parent-open").read().get("opened") is True
        res_reloaded = json.loads(p_reloaded.handle_tool_call("everos_board", {}))
        assert res_reloaded.get("ok") is True, res_reloaded
        assert engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"] == {
            "project_id": "proj-o",
            "session": "parent-open",
        }

        # 2. Compressed child inherits auto project_id="proj-o" and upload=False,
        # but has NEVER opened its own engine_id -> must omit session and succeed.
        p_auto = mod.EverosMemoryProvider()
        p_auto.initialize("parent-auto", cwd=real_dir)
        p_auto.prefetch("How does Omega auto work?", session_id="parent-auto")
        p_auto.run_command("off", "", session_id="parent-auto")
        child_controls = p_auto._controls("child-comp")
        child_controls.inherit(p_auto._controls("parent-auto"))
        p_child = mod.EverosMemoryProvider()
        p_child.initialize("child-comp", cwd=real_dir)
        res_child = json.loads(p_child.handle_tool_call("everos_board", {}))
        assert res_child.get("ok") is True, res_child
        assert engine.only("POST", "/mcp")[-1]["body"]["params"]["arguments"] == {
            "project_id": "proj-o",
        }
    finally:
        engine.close()


def test_hermes_status_handles_scope_generation_race_and_connection_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    proj_dir = tmp_path / "repo"
    proj_dir.mkdir()
    real_dir = str(proj_dir.resolve())
    engine = _FakeEveros2Engine()
    engine.projects = [{"id": "proj-s", "name": "Sigma", "access": "member"}]
    engine.assistant_scope = {
        "outside_projects": True,
        "project_modes": {"proj-s": "collab"},
    }
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()
    controls_mod = import_module(f"{mod.__name__}.application.controls")
    mem_mod = import_module(f"{mod.__name__}.ports.memory")
    try:
        # 1. /off -> /on during assistant_scope() keeps upload=True but bumps privacy_gen:
        # must NOT report stale observed_in_session from the old generation.
        p = mod.EverosMemoryProvider()
        p.initialize("status-gen-race", cwd=real_dir)
        controls = p._controls("status-gen-race")
        with p._lock:
            p._captures["status-gen-race"] = controls.read()["privacy_gen"]
        orig_scope = mod.Everos2Client.assistant_scope

        def flip_off_on_during_scope(self_client, *a, **kw):
            out = orig_scope(self_client, *a, **kw)
            controls_mod.update_controls(controls, "off")
            controls_mod.update_controls(controls, "on")
            return out

        monkeypatch.setattr(mod.Everos2Client, "assistant_scope", flip_off_on_during_scope)
        st = json.loads(p.handle_tool_call("everos_status", {}))
        assert st.get("ok") is True, st
        assert st.get("upload") is True
        assert st.get("capture") != "observed_in_session"

        # 2. Connection/scope block during assistant_scope() must NOT return connection="verified".
        def block_during_scope(self_client, *a, **kw):
            raise mem_mod.ControlBlockedError("Connection changed.")

        monkeypatch.setattr(mod.Everos2Client, "assistant_scope", block_during_scope)
        st_blocked = json.loads(
            p.handle_tool_call("everos_status", {"project_id": "proj-s"})
        )
        assert st_blocked.get("ok") is False
        assert st_blocked.get("connection") != "verified"
        assert "requested_project" not in st_blocked
    finally:
        engine.close()


def test_hermes_sqlite_busy_retries_compression_ancestry_and_persistent_failure_locks_personal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import sqlite3
    import sys
    import types

    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("EVEROS_PLUGIN_CONSOLIDATE_AUTO", "false")
    monkeypatch.setenv("EVEROS_PLUGIN_LANG", "en")
    proj_dir = tmp_path / "repo"
    proj_dir.mkdir()
    real_dir = str(proj_dir.resolve())
    engine = _FakeEveros2Engine()
    engine.projects = [{"id": "proj-a", "name": "Alpha", "access": "member"}]
    engine.project_anchors["proj-a"] = [{"kind": "path", "value": real_dir}]
    engine.assistant_scope = {
        "outside_projects": True,
        "project_modes": {"proj-a": "collab"},
    }
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()
    history_mod = import_module(f"{mod.__name__}.adapters.hosts.hermes.history")
    try:
        # 1. Transient SQLite "database is locked" retries cleanly and inherits parent project A.
        parent = mod.EverosMemoryProvider()
        parent.initialize("parent-a", cwd=real_dir)
        p_ctrl = parent._controls("parent-a")
        with p_ctrl.locked() as st:
            st["destination"] = "project"
            st["project_id"] = "proj-a"
            st["initial_project"] = "proj-a"
            st["upload"] = True
            p_ctrl.save(st)

        attempts = {"n": 0}

        class _FlakySessionDB:
            def __init__(self, path=None, read_only=True):
                attempts["n"] += 1
                if attempts["n"] < 2:
                    raise sqlite3.OperationalError("database is locked")

            def get_session(self, sid):
                if sid == "child-retry":
                    return {"parent_session_id": "parent-a", "model_config": "{}"}
                if sid == "parent-a":
                    return {"end_reason": "compression"}
                return None

            def close(self):
                pass

        fake_state_mod = types.ModuleType("hermes_state")
        fake_state_mod.SessionDB = _FlakySessionDB
        monkeypatch.setitem(sys.modules, "hermes_state", fake_state_mod)
        monkeypatch.setattr(history_mod.time, "sleep", lambda _s: None)

        child_ok = mod.EverosMemoryProvider()
        child_ok.initialize("child-retry", cwd=real_dir)
        c_ok_state = child_ok._controls("child-retry").read()
        assert attempts["n"] == 2
        assert c_ok_state["destination"] == "project"
        assert c_ok_state["project_id"] == "proj-a"
        assert c_ok_state["upload"] is True

        # 2. Persistent DB failure locks the compressed segment to personal + upload=False,
        # blocking both automatic capture and team/project MCP writes with zero extra state machine.
        class _AlwaysLockedDB:
            def __init__(self, path=None, read_only=True):
                raise sqlite3.OperationalError("database is locked")

        fake_state_mod.SessionDB = _AlwaysLockedDB
        child_fail = mod.EverosMemoryProvider()
        child_fail.initialize("child-locked", cwd=real_dir)
        c_fail_state = child_fail._controls("child-locked").read()
        assert c_fail_state["destination"] == "personal"
        assert c_fail_state["upload"] is False
        assert c_fail_state.get("initial_project") is None
        reqs_before = len(engine.calls)
        child_fail.sync_turn("off msg", "off reply", session_id="child-locked")
        denied = json.loads(
            child_fail.handle_tool_call(
                "everos_push", {"kind": "fact", "content": "leak", "project_id": "proj-a"}
            )
        )
        assert denied["ok"] is False
        assert len(engine.calls) == reqs_before
    finally:
        engine.close()
