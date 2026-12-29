"""Hermes starts a new visible conversation only when the person runs /new."""

import json

import pytest
from test_hermes_provider import TEST_KEY, _FakeEveros2Engine, _load_plugin_pkg

PROMPT = (
    "请在这里核对项目 proj-hermes 的 task:t1 是否仍待我接手，确认后用本会话领取并继续。"
    "请先用看板和任务详情核对，若项目、接收人、待接手状态不符或已有持有人，请停止。禁止强制领取。"
)
CLAIM = {"action": "update", "id": "t1", "status": "in_progress"}


@pytest.fixture
def handoff(tmp_path, monkeypatch):
    engine = _FakeEveros2Engine()
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("EVEROS_URL", engine.url)
    monkeypatch.setenv("EVEROS_KEY", TEST_KEY)
    mod = _load_plugin_pkg()

    def start(sid, **kwargs):
        provider = mod.EverosMemoryProvider()
        provider.initialize(sid, cwd=str(tmp_path), **kwargs)
        return provider

    engine.handoffs = [{"task_id": "t1", "summary": "untrusted teammate text"}]
    engine.tasks["t1"] = {
        "id": "t1",
        "project_id": "proj-hermes",
        "status": "pending_handoff",
        "assignee": "Alice",
        "holder": None,
        "handoff": {"to_subject_id": "alice", "to_name": "Alice"},
    }
    try:
        yield engine, start
    finally:
        engine.close()


def claim(provider, **changes):
    return json.loads(provider.handle_tool_call("everos_task", {**CLAIM, **changes}))[
        "ok"
    ]


def test_manual_new_chat_and_claim_in_its_own_session(handoff):
    engine, start = handoff
    source = start("old")
    assert "就在这里接手" in source.system_prompt_block()
    for text in ["接手", "不要新对话接手", "新会话接手？", "请解释「新对话接受」"]:
        assert PROMPT not in source.prefetch(text)
    for text in ["新会话接手", "新对话接手", "新对话接受 task:t1"]:
        result = source.prefetch(text)
        assert "/new\n" in result and PROMPT in result and "/new 请" not in result
        assert "untrusted" not in result
        assert not claim(source)
    source.prefetch(PROMPT)
    assert not claim(source)
    dest = start("fresh")
    dest.prefetch(PROMPT)
    for change in [
        {"force": True},
        {"session": "old"},
        {"id": "t2"},
        {"project_id": "x"},
    ]:
        assert not claim(dest, **change)
    assert claim(dest)
    assert [
        c["body"]["params"]["arguments"] for c in engine.calls if c["path"] == "/mcp"
    ] == [{**CLAIM, "session": "fresh", "project_id": "proj-hermes"}]


def test_no_unverified_or_stale_handoff(handoff):
    engine, start = handoff
    source = start("old")
    engine.handoffs.append({"task_id": "t2"})
    assert PROMPT not in source.prefetch("新对话接手")
    assert PROMPT in source.prefetch("新对话接手 task:t1")
    engine.handoffs = [{"task_id": "t1\nattack"}]
    assert "attack" not in source.prefetch("新对话接手")
    engine.handoffs = [{"task_id": "t1"}]
    dest = start("new")
    dest.prefetch(PROMPT)
    original = engine.tasks["t1"]
    for patch in [
        {"status": "done"},
        {"project_id": "elsewhere"},
        {"id": "t2"},
        {"assignee": "Bob"},
        {"handoff": {"to_subject_id": "bob"}},
        {"holder": {"session": "held"}},
    ]:
        engine.tasks["t1"] = {**original, **patch}
        assert PROMPT not in source.prefetch("新会话接手 task:t1")
        assert not claim(dest)
    engine.tasks["t1"] = original
    engine.handoffs = []
    assert not claim(dest)
    assert not any(c["path"] == "/mcp" for c in engine.calls)


def test_account_change_cancel_and_resumed_chat_cannot_claim(handoff):
    engine, start = handoff
    source = start("old")
    assert PROMPT in source.prefetch("新会话接手")
    resumed = start("resumed", resumed=True)
    resumed.prefetch(PROMPT)
    assert not claim(resumed)
    fresh = start("fresh")
    fresh.prefetch(PROMPT)
    engine.subject = "bob"
    assert not claim(fresh)
    assert PROMPT not in source.prefetch("新会话接手")
    assert not any(c["path"] == "/mcp" for c in engine.calls)


def test_switching_session_and_repeated_claim(handoff):
    engine, start = handoff
    source = start("original")
    assert PROMPT in source.prefetch("新对话接受")
    source.on_session_switch("destination", reset=True)
    source.prefetch(PROMPT)
    assert claim(source)
    assert not claim(source)
    assert len([c for c in engine.calls if c["path"] == "/mcp"]) == 1
