"""Pin tool decisions and the arguments a session may contribute to each call.

The inputs represent host facts and untrusted tool arguments separately.
Automatic recording switches (`upload` / `paused`) govern hooks only and never
block explicit tool calls; only scope isolation and server ACL restrict tools.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from typing import Any
from urllib.error import URLError
from urllib.request import OpenerDirector, Request

import pytest

from hermes import EverosMemoryProvider, client
from hermes.controls import SessionControls
from hermes.core.tools.access import decide_tool_access
from compat.client_config import ASSISTANTS

HERE = Path(__file__).parent
CASES = json.loads((HERE / "tool_access.json").read_text())
Json = dict[str, Any]


@pytest.fixture(scope="module")
def javascript(tmp_path_factory: pytest.TempPathFactory) -> Json:
    """The build registry enumerates adapters, the shared examples supply policy."""
    home = tmp_path_factory.mktemp("tool-permission")
    proc = subprocess.run(
        ["node", str(HERE / "tool_access.mjs")],
        cwd=home,
        env={"HOME": str(home), "TMPDIR": str(home), "PATH": os.environ["PATH"]},
        input=json.dumps(
            [
                {
                    k: row[k]
                    for k in (
                        "id",
                        "tool",
                        "args",
                        "state",
                        "turn",
                        "bridge",
                        "primary",
                        "parent_state",
                    )
                    if k in row
                }
                for row in CASES
            ]
        ),
        text=True,
        capture_output=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    adapters = json.loads(proc.stdout)
    assert set(adapters) == set(ASSISTANTS) - {"hermes"}
    assert {adapter["controls"] for adapter in adapters.values()} == {False, True}
    return adapters


@pytest.mark.parametrize("case", CASES, ids=lambda row: row["id"])
def test_tool_access(case: Json, javascript: Json) -> None:
    """A local grant cannot manufacture project, session or private read access."""
    raw_state = dict(case["state"])
    if raw_state.pop("wrote", False):
        raw_state.setdefault("sent", {"m1": 1})
    state = {"upload": True, "destination": "auto", **raw_state}
    before = deepcopy(state)
    args = deepcopy(case["args"])
    raw_parent = dict(case["parent_state"]) if "parent_state" in case else None
    if raw_parent is not None and raw_parent.pop("wrote", False):
        raw_parent.setdefault("sent", {"m1": 1})
    parent_state = (
        {"upload": True, "destination": "auto", **raw_parent}
        if raw_parent is not None
        else None
    )
    call = decide_tool_access(
        case["tool"],
        args,
        state,
        own_session="engine",
        primary=case.get("primary", True),
        parent_state=parent_state,
    )
    assert state == before
    assert args == case["args"]
    expected = case["expect"]
    assert call.allowed is (expected["reason"] in {"allowed", "local_status"})
    assert call.reason == expected["reason"]
    if call.allowed:
        assert call.arguments == expected.get("args", {})
        assert call.omit_workspace is case.get("omit_workspace", False)
    else:
        assert call.denial
    for host, adapter in javascript.items():
        wanted = case.get("controls", expected) if adapter["controls"] else expected
        assert adapter["outcomes"][case["id"]] == wanted, host


@pytest.mark.parametrize(
    "case", [row for row in CASES if row.get("bridge")], ids=lambda row: row["id"]
)
def test_tool_dispatch(
    case: Json, javascript: Json, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Even if a host skips the hook, enforce privacy before serializing a call."""
    for host, adapter in javascript.items():
        if "bridge" not in adapter:
            continue
        result = adapter["bridge"][case["id"]].copy()
        if result["reason"] == "allowed":
            assert result.pop("tool") == case["tool"], host
            anchored = result.pop("anchors")
            if case.get("omit_workspace"):
                assert not anchored, host
        expected = case["expect"]
        if adapter["controls"]:
            expected = case.get("controls", expected)
        assert result == expected, host

    for name in os.environ.copy():
        if name.startswith(("EVEROS_", "XDG_", "HERMES_")):
            monkeypatch.delenv(name)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("EVEROS_URL", "http://127.0.0.1:8901")
    monkeypatch.setenv("EVEROS_KEY", "original")
    attempts: list[Request] = []

    def observe(_opener: OpenerDirector, request: Request, *, timeout: float) -> None:
        attempts.append(request)
        raise URLError("Offline contract boundary")

    def no_socket(*args: object) -> None:
        pytest.fail("Unexpected socket during tool dispatch")

    monkeypatch.setattr(OpenerDirector, "open", observe)
    monkeypatch.setattr(socket.socket, "connect", no_socket)
    cfg = client.load_client_config()
    # A paused target comes from a real change of identity, not a flag supplied
    # by the tool. Restoring the old connection would clear that flag on read.
    facts = case["state"]
    original = replace(cfg, key="previous") if facts.get("target_paused") else cfg
    # Short host IDs reach the engine unchanged. Never forge a foreign saved ID.
    session = "engine"
    controls = SessionControls(original, session)
    with controls.locked() as state:
        for name in (
            "upload",
            "destination",
            "personal_confirmed",
            "initial_project",
            "project_id",
        ):
            if name in facts:
                state[name] = facts[name]
        if facts.get("wrote"):
            state["sent"] = {"m1": 1}
        assert state["engine_id"] == session
        controls.save(state)
    provider = EverosMemoryProvider()
    provider.initialize(session, cwd=str(tmp_path), hermes_home=str(tmp_path))
    current = SessionControls(cfg, session)
    before = current.read()
    assert bool(before.get("target_paused")) == bool(facts.get("target_paused"))
    result = json.loads(
        provider.handle_tool_call("everos_" + case["tool"], case["args"])
    )
    assert current.read() == before
    if case["expect"]["reason"] != "allowed":
        assert not attempts
        assert result["ok"] is False and result["message"]
        return
    [request] = attempts
    assert request.get_method() == "POST"
    assert request.full_url == cfg.url + "/mcp"
    assert request.get_header("Authorization") == "Bearer original"
    if case.get("omit_workspace"):
        assert not request.has_header("X-everos-anchors")
    assert json.loads(request.data) == {
        "id": 1,
        "jsonrpc": "2.0",
        "method": "tools/call",
        "params": {"name": case["tool"], "arguments": case["expect"]["args"]},
    }
