"""Exercise both installed plugin interfaces against the same protocol examples.

No host CLI or HTTP server. Capture fetch and urllib requests after serialization,
and examine the actual profile and private receipt files after each operation.
"""

from __future__ import annotations

import base64
import io
import json
import os
import socket
import subprocess
from dataclasses import replace
from pathlib import Path
from typing import Any
from urllib.request import OpenerDirector, Request

import pytest

from hermes import (
    EverosMemoryProvider,
    _map_turn_messages,
    _redact_invite_codes,
    client,
    pending_join,
)
from hermes.connection_policy import recording_block
from hermes.controls import SessionControls

HERE = Path(__file__).parent
CASES = json.loads((HERE / "scenarios.json").read_text())
SERVER = "http://127.0.0.1:8901"
OTHER = "http://127.0.0.1:8902"
WEB = "http://127.0.0.1:8903"
BASE = SERVER + "/api/v3"
SECRET = "contract-proof-only"
HASHES = ["b" * 64, "c" * 64]
Json = dict[str, Any]


def invitation(server: str, kind: str) -> str:
    """Build a synthetic wire example independently of the plugin parsers."""
    payload = json.dumps({"u": server, "s": "unit-test-only", "k": kind})
    encoded = base64.b32encode(payload.encode()).decode().lower().rstrip("=")
    return "evr-inv-" + encoded


PROJECT = invitation(SERVER, "project")
OTHER_PROJECT = invitation(OTHER, "project")
INPUTS = {
    "project": PROJECT,
    "other": OTHER_PROJECT,
    "device": invitation(SERVER, "device"),
    "team": "ABCDEF" * 4 + "23",
    "web_confirmation": "0" * 6,
    "fingerprint": "a1" * 4,
    "legacy_code": "b2" * 8,
    "web": WEB,
    "server": SERVER,
    "elsewhere": OTHER,
}
API = {
    "anchor-check": [
        "POST",
        BASE + "/me/recording-check",
        "Bearer original",
        {"anchor_hashes": HASHES},
        None,
    ],
    "hermes_status": ["GET", BASE + "/status", "Bearer original", None, None],
    "codex_status": ["GET", BASE + "/me/join-requests", "Bearer original", None, None],
    "me": ["GET", BASE + "/me", "Bearer original", None, None],
    "candidate-me": ["GET", BASE + "/me", "Bearer candidate", None, None],
    "scope": ["GET", BASE + "/me/assistant-scope", "Bearer original", None, None],
    "preview": [
        "POST",
        BASE + "/collab/invites/preview",
        "Bearer original",
        {"code": PROJECT},
        None,
    ],
    "anonymous-preview": [
        "POST",
        BASE + "/collab/invites/preview",
        None,
        {"code": PROJECT},
        None,
    ],
    "other-preview": [
        "POST",
        OTHER + "/api/v3/collab/invites/preview",
        None,
        {"code": OTHER_PROJECT},
        None,
    ],
    "cloud-preview": [
        "POST",
        BASE + "/invites/preview",
        "Bearer original",
        {"code": PROJECT},
        None,
    ],
    "status": [
        "POST",
        BASE + "/collab/invites/status",
        "Bearer original",
        {"request_id": "R"},
        None,
    ],
    "cloud-status": [
        "POST",
        BASE + "/invites/status",
        "Bearer original",
        {"request_id": "R"},
        None,
    ],
    "candidate-status": [
        "POST",
        BASE + "/collab/invites/status",
        "Bearer candidate",
        {"request_id": "R"},
        None,
    ],
    "candidate-cloud-status": [
        "POST",
        BASE + "/invites/status",
        "Bearer candidate",
        {"request_id": "R"},
        None,
    ],
    "proof": ["POST", BASE + "/collab/invites/status", None, {"proof": SECRET}, None],
}


def response(data: Json, status: int = 200, headers: Json | None = None) -> Json:
    return {
        "body": {"data" if status == 200 else "error": data},
        "status": status,
        "headers": headers or {},
    }


def inputs(group: str, given: Json) -> Json:
    """Construct inputs without referring to expected results."""
    space = {"space_id": given["space"]} if "space" in given else {}
    identity = {} if given.get("legacy") else {"subject": "u"}
    account = {"url": SERVER, "key": "original", **identity, **space}
    profile = {
        "current": "default",
        "default": "default",
        "profiles": {"default": account},
        "assistants": {"peer": "default"},
    }
    receipt = {
        "server": SERVER,
        "context": "a" * 64,
        "request_id": "R",
        "subject_id": "u",
        "project_id": "A",
        "paired": bool(space),
        **space,
    }
    if given.get("new"):
        receipt.update(proof=SECRET, candidate="candidate")
    project = {"id": "A", "access": given.get("access", "member")}
    if given.get("archived"):
        project["archived_at"] = "2026-09-10"
    me = {
        "subject": {"id": given.get("subject", "u")},
        "management": given.get("management", False),
        "projects": [project] if project["access"] else [],
    }
    if group == "lookup":
        project.update(name="Atlas", secret="NOT_PUBLIC")
        me["projects"].extend(
            [
                {
                    "id": "B",
                    "name": "Notes",
                    "access": "member",
                    "secret": "NOT_PUBLIC",
                },
                {"id": "C", "name": "Notes", "access": "viewer"},
                {
                    "id": "D",
                    "name": "Old",
                    "access": "member",
                    "archived_at": "2026-09-10",
                },
            ]
        )
    headers = (
        {"X-EverOS-Space-Id": given["spaceHeader"]} if given.get("spaceHeader") else {}
    )
    result = {
        "subject_id": given.get("receiptSubject", "u"),
        "project_id": given.get("receiptProject", "A"),
        "request_id": "R",
        "status": given.get("status", "joined"),
        **space,
    }
    if "receiptSpace" in given:
        result["space_id"] = given["receiptSpace"]
    scope = {
        "outside_projects": given.get("outside", False),
        "project_modes": given.get("modes", {}),
    }
    responses = {
        BASE + "/me/recording-check": response({}, 404)
        if given.get("oldService")
        else response(given.get("check", {})),
        BASE + "/status": response({"tracks": {}}),
        BASE + "/me/join-requests": response({"items": []}),
        BASE + "/me": response(
            {"code": given.get("meError", "error")}, given["meStatus"]
        )
        if given.get("meStatus")
        else response(me, headers=headers),
        BASE + "/me/assistant-scope": response({}, 404)
        if given.get("oldService")
        else response(scope),
        BASE + ("/invites/status" if space else "/collab/invites/status"): response(
            {"code": given["error"]}, 409
        )
        if given.get("error")
        else response(result),
    }
    facts = dict(given)
    if "input" in given:
        facts["input"] = given["input"].format_map(INPUTS)
    if group == "invitation":
        details = {
            "project_id": "A",
            "project_name": "Atlas",
            "require_approval": False,
            "status": "available",
            **({"subject_id": "u"} if not given.get("anonymous") else {}),
            **({"space_name": "Lab"} if space else {}),
            **space,
            **given.get("preview", {}),
        }
        reply = (
            response({"code": given.get("error", "unavailable")}, given["http"])
            if "http" in given
            else response(details)
        )
        for name in ("preview", "other-preview", "cloud-preview"):
            responses[API[name][1]] = reply
    if group == "privacy":
        responses[BASE + "/memories/search"] = response({"items": []})
        responses[BASE + "/memories/add"] = response({"accepted": 1})
    if given.get("stale"):
        facts["stale"] = {
            **profile,
            "profiles": {"default": {**account, "key": "concurrent"}},
        }
    return {
        "hashes": HASHES.copy(),
        "group": group,
        "facts": facts,
        "server": SERVER,
        "profile": None if given.get("new") else profile,
        "receipt": receipt,
        "destination": {
            "url": SERVER,
            "key": "candidate",
            "subject": "u",
            **space,
            **given.get("change", {}),
        },
        "responses": responses,
    }


def hermes(scenario: Json, env: dict[str, str]) -> object:
    cfg = client.load_client_config(env)
    assert not cfg.profile_error and not cfg.needs_approval
    facts = scenario["facts"]

    def commit() -> None:
        client.write_client_config(
            cfg.client_config,
            **scenario["destination"],
            profile=cfg.profile,
            env=env,
            authorized=True,
            recover=facts.get("recover", False),
            expected=cfg.profile_snapshot,
            global_file=cfg.global_file,
        )

    match scenario["group"]:
        case "invitation":
            return client.redeem_invite(
                raw_code=facts["input"],
                action=facts.get("action", "inspect"),
                expected_project=facts.get("expectedProject"),
                expected_target=facts.get("expectedTarget"),
                review=True,
                config=cfg,
                env=env,
            )
        case "privacy":
            api = client.Everos2Client(cfg.url, cfg.key)
            query = facts["input"]
            result = {"intercepted": client.includes_credential(query)}
            masked = _redact_invite_codes(query)
            if "[redacted-confirmation]" in masked:
                result["masked"] = masked
            mapped = _map_turn_messages(
                [{"role": "user", "content": query}],
                user_id="u",
                agent_id="a",
                engine_session_id="contract",
            )
            result["mapped"] = [row["content"] for row in mapped]
            for action, request in (
                ("recall", lambda: api.search(query=query, top_k=3)),
                (
                    "capture",
                    lambda: api.add_messages(
                        session_id="contract",
                        messages=[{"role": "user", "content": query}],
                    ),
                ),
            ):
                try:
                    result[action] = request()
                except client.EverosError as error:
                    assert error.code == "CREDENTIAL_IN_INPUT"
                    assert query not in str(error)
                    result[action] = error.code
            return result
        case "identity":
            me: Json = {}
            reason = client.credential_status(
                cfg, facts.get("target", SERVER), verified=me
            )
            result = {"reason": reason}
            if me:
                result["subject"] = me["subject"]["id"]
                if me.get("space_id"):
                    result["space"] = me["space_id"]
            return result
        case "application":
            pending_join.keep(cfg, scenario["receipt"])
            if facts.get("stale"):
                cfg.client_config.write_text(json.dumps(facts["stale"]))
                assert client.load_client_config(env).needs_approval
            if facts.get("switch"):
                commit()

            def resume() -> list[Json]:
                return client.resume_applications(
                    facts.get("trigger", "status"),
                    project_id=facts.get("project"),
                    env=env,
                )

            rows = resume()
            if facts.get("retry"):
                rows.extend(resume())
            progress = []
            for row in rows:
                assert not {
                    "proof",
                    "candidate",
                    "key",
                    "context",
                    "verifier",
                }.intersection(row)
                event = {"reason": row["status"]}
                if row["status"] == "joined":
                    event.update(
                        project=row["project_id"],
                        subject=row["subject_id"],
                        access=row["access"],
                    )
                    if row.get("space_id"):
                        event["space"] = row["space_id"]
                progress.append(event)
            return progress
        case "anchor":
            api = client.Everos2Client(cfg.url, cfg.key)
            return api.recording_check(anchor_hashes=scenario["hashes"], timeout=2)
        case "recording":
            api = client.Everos2Client(cfg.url, cfg.key)
            scope = api.assistant_scope()
            me = api.me()
            reason = recording_block(scope, me["projects"], facts["project"])
            return {
                "reason": reason,
                "destination": None if reason else (facts["project"] or "personal"),
            }
        case "lookup" | "status":
            provider = EverosMemoryProvider()
            provider.initialize("contract", cwd=env["HOME"], hermes_home=env["HOME"])
            session = SessionControls(cfg, "contract")
            with session.locked() as state:
                if "project" in facts:
                    state["initial_project"] = facts["project"]
                if facts.get("personal"):
                    state["destination"] = "personal"
                session.save(state)
            before = session.read()
            if scenario["group"] == "lookup":
                args = {"action": "list", **facts.get("extra", {})}
                data = json.loads(provider.handle_tool_call("everos_connector", args))
                assert session.read() == before
                return {"ok": False} if data.get("ok") is False else data
            data = json.loads(provider.handle_tool_call("everos_status", {}))
            assert session.read() == before
            # A management credential is rejected before the provider probes memory.
            if data.get("connection") == "management":
                data.setdefault("capture", "not_verified")
                data.setdefault("recall", "not_verified")
            return {
                **{
                    k: data[k] for k in ("connection", "capture", "recall") if k in data
                },
                "project_reads": bool(data.get("project_reads")),
            }
        case "session":
            session = SessionControls(cfg, "contract")
            with session.locked() as state:
                state.update(
                    initial_project=facts.get("project", "A"),
                    upload=facts.get("upload", True),
                )
                session.save(state)
            state = SessionControls(replace(cfg, **facts["change"]), "contract").read()
            if facts.get("resume"):
                assert state["target_paused"]
                state = session.read()
            return {
                "paused": state.get("target_paused", False),
                "upload": state["upload"],
                "project": state["initial_project"],
            }
        case "commit":
            if facts.get("stale"):
                cfg.client_config.write_text(json.dumps(facts["stale"]))
            try:
                commit()
            except ValueError as error:
                if "pins a different identity" in str(
                    error
                ) or "connection changed before saving" in str(error):
                    return "blocked"
                raise
            return "saved"
        case _:
            raise AssertionError("Unknown contract")


class Reply(io.BytesIO):
    def __init__(self, response: Json) -> None:
        super().__init__(json.dumps(response["body"]).encode())
        self.headers = response["headers"]
        self.status = response["status"]


def run_hermes(scenario: Json, env: dict[str, str], patch: pytest.MonkeyPatch) -> Json:
    requests = []

    def observe(_opener: OpenerDirector, request: Request, *, timeout: float) -> Reply:
        headers = {k.lower(): v for k, v in request.header_items()}
        requests.append(
            [
                request.get_method(),
                request.full_url,
                headers.get("authorization"),
                json.loads(request.data) if request.data else None,
                headers.get("x-everos-recording-check"),
            ]
        )
        return Reply(scenario["responses"][request.full_url])

    def no_socket(*args: object) -> None:
        raise AssertionError("Unexpected socket during unit test")

    patch.setattr(socket.socket, "connect", no_socket)
    patch.setattr(OpenerDirector, "open", observe)
    for name in os.environ.copy():
        if name.startswith(("EVEROS_", "XDG_", "HERMES_")):
            patch.delenv(name)
    for name, value in env.items():
        patch.setenv(name, value)
    return {"outcome": hermes(scenario, env), "requests": requests}


def run_codex(scenario: Json, env: dict[str, str]) -> Json:
    proc = subprocess.run(
        ["node", str(HERE / "codex.mjs")],
        input=json.dumps(scenario),
        text=True,
        env=env,
        cwd=env["HOME"],
        capture_output=True,
        timeout=15,
    )
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


def check_receipt(file: Path, expected: str, initial: Json) -> None:
    if expected == "removed":
        assert not file.exists()
        return
    assert file.stat().st_mode & 0o077 == 0
    [row] = json.loads(file.read_text())
    if expected == "held":
        for k, v in initial.items():
            assert row[k] == v
    else:
        assert expected == "completed"
        assert set(row) == {"completed", "introduced"}
        assert len(row["completed"]) == 64 and row["introduced"] is False


def resulting_profile(actor: str, change: str | None, scenario: Json) -> Json | None:
    """All other assistants must keep their original destination on a local switch."""
    existing = scenario["profile"]
    if not change:
        return scenario["facts"].get("stale") or existing
    target = scenario["destination"]
    if change == "first":
        return {
            "current": "default",
            "default": "default",
            "profiles": {"default": target},
            "assistants": {},
            **target,
        }
    profiles = existing["profiles"].copy()
    bindings = existing["assistants"].copy()
    if change == "recover":
        profiles["default"] = target
    else:
        assert change in {"assistant", "inactive"}
        profiles[actor] = target
        if change == "assistant":
            bindings[actor] = actor
    # Pre-profile readers use the flat mirror, including after a private switch.
    return {
        **existing,
        "profiles": profiles,
        "assistants": bindings,
        **profiles["default"],
    }


@pytest.mark.parametrize(
    ("group", "case"),
    [
        pytest.param(group, case, id=f"{group}-{case['id']}")
        for group, cases in CASES.items()
        for case in cases
    ],
)
def test_contract(
    group: str, case: Json, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both implementations must meet the declared contract, even if both drift."""
    scenario = inputs(group, case["given"])
    for actor in ("codex", "hermes"):
        # Read-only diagnostics differ: JS checks application history in parallel
        # with scope; Hermes reads the engine's capabilities before the scope.
        probes = case["requests"]
        if "host_status" in probes:
            probes = (
                ["me", "scope", "codex_status"]
                if actor == "codex"
                else ["me", "hermes_status", "scope"]
            )
        expected = {"outcome": case["expect"], "requests": []}
        if group == "privacy" and probes:
            assert probes == ["search", "add"]
            text = scenario["facts"]["input"]
            query = {"query": text, "top_k": 3, "tier": "medium", "track": "work"}
            body = {
                "session_id": "contract",
                "messages": [{"role": "user", "content": text}],
            }
            expected["requests"] = [
                ["POST", BASE + "/memories/search", "Bearer original", query, None],
                ["POST", BASE + "/memories/add", "Bearer original", body, None],
            ]
        else:
            expected["requests"] = [API[name] for name in probes]
        home = tmp_path / actor
        file = home / ".config/everos2/client.json"
        file.parent.mkdir(parents=True)
        if scenario["profile"]:
            file.write_text(json.dumps(scenario["profile"]))
            file.chmod(0o600)
        env = {
            "HOME": str(home),
            "TMPDIR": str(home),
            "PATH": os.environ["PATH"],
            "EVEROS_NO_BROWSER": "1",
        }
        if scenario["facts"].get("space") or scenario["facts"].get("gateway"):
            env["EVEROS_CLOUD_URL"] = SERVER
            env["EVEROS_CLOUD_WEB_URL"] = WEB
        if scenario["facts"].get("pinned"):
            env["EVEROS_PROFILE"] = "default"
        result = (
            run_codex(scenario, env)
            if actor == "codex"
            else run_hermes(scenario, env, monkeypatch)
        )
        if group == "invitation":
            outcome = result["outcome"]
            private = (
                PROJECT,
                OTHER_PROJECT,
                SECRET,
                INPUTS["device"],
                INPUTS["team"],
                "evk_abcdefgh",
            )
            assert not any(token in json.dumps(outcome) for token in private)
            assert outcome.pop("message")
            # JS includes the space label. Both expose the verified space ID.
            if "space_name" in outcome.get("data", {}):
                assert outcome["data"].pop("space_name") == "Lab"
            assert not list(home.rglob("*.pair"))
        if group == "privacy" and actor == "codex":
            # The JS prompt hook can let an ordinary invitation reach the host.
            # This is independent of the ban on recall and memory uploads.
            assert result["outcome"].pop("invitation") is case.get("invitation", False)
        if group == "privacy" and actor == "hermes":
            # Quoted controls are ordinary prose to the command parser. The
            # recorder still has to remove a copied private verification code.
            allowed = (
                [] if case["expect"]["intercepted"] else [scenario["facts"]["input"]]
            )
            assert result["outcome"].pop("mapped") == allowed
        assert result == expected, actor
        saved = json.loads(file.read_text()) if file.exists() else None
        assert saved == resulting_profile(actor, case.get("change"), scenario), actor
        if file.exists():
            assert file.stat().st_mode & 0o077 == 0
        receipt = Path(f"{file}.{actor}.applications")
        check_receipt(receipt, case.get("receipt", "removed"), scenario["receipt"])
