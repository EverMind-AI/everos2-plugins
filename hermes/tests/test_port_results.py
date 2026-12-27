"""Exercise bound operations in a temporary installation, including the native Python provider."""

from __future__ import annotations

import json
import os
from collections.abc import Mapping
from dataclasses import fields, is_dataclass
from functools import partial
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from typing import Any

import pytest

from hermes.adapters.hosts.hermes.assembly import native
from hermes.core.connection.addresses import normalize_url
from hermes.ports.client import EverosError
from hermes.ports.profiles import ProfileDecision


def _neutral(value: Any) -> None:
    """Review public attributes, including non-JSON views and nested response data."""
    forbidden = {
        "route",
        "gateway",
        "deployment",
        "provider",
        "paired",
        "cloud_invite",
        "browser_login",
        "invitation_prefix",
        "receipt_scope",
        "claims_path",
        "exchange_failure",
        "workspace",
        "claims",
        "link_invites",
        "reason_code",
        "service_registry",
    }
    if isinstance(value, Mapping):
        assert not forbidden.intersection(value)
        for item in value.values():
            _neutral(item)
    elif isinstance(value, (tuple, list)):
        for item in value:
            _neutral(item)
    elif not isinstance(value, (str, int, float, bytes, Path, type(None))):
        assert not forbidden.intersection(dir(value))
        if is_dataclass(value):
            for field in fields(value):
                if not field.name.startswith("_"):
                    _neutral(getattr(value, field.name))


def test_all_native_operation_results(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    me = {"subject": {"id": "person"}, "projects": [{"id": "P", "access": "member"}]}
    scope = {"outside_projects": False, "project_modes": {}}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def do_GET(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            data = {
                **me,
                **scope,
                "status": "joined",
                "subject_id": "person",
                "project_id": "P",
                "require_approval": False,
                "offer": False,
            }
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"data": data}).encode())

        def do_POST(self) -> None:
            self.do_GET()

        def do_PATCH(self) -> None:
            self.do_GET()

    # Only generated test inputs are sent. The loopback fixture never forwards an invitation.
    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        try:
            _exercise(
                tmp_path,
                monkeypatch,
                "http://127.0.0.1:" + str(server.server_port),
                me,
                scope,
            )
        finally:
            server.shutdown()
            thread.join(2)


def _exercise(tmp_path, monkeypatch, target, me, scope):
    file = tmp_path / "client.json"
    env = {
        "HOME": str(tmp_path),
        "HERMES_HOME": str(tmp_path),
        "PYTHONDONTWRITEBYTECODE": "1",
        "EVEROS_AUTH__CLIENT_CONFIG": str(file),
        "PATH": os.environ["PATH"],
        "GIT_CEILING_DIRECTORIES": str(tmp_path.parent),
        "NO_PROXY": "127.0.0.1",
    }
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    ports = {
        "service": native.service,
        "host": native.host,
        "local": native.local,
        "profiles": native.local.profiles,
        "applications": native.local.applications,
    }
    pending = {
        (name, k)
        for name, obj in ports.items()
        for k in dir(obj)
        if not k.startswith("_") and callable(getattr(obj, k))
    }

    def check(group, method, *args, **kwargs):
        pending.remove((group, method))
        value = getattr(ports[group], method)(*args, **kwargs)
        _neutral(value)
        return value

    cfg = _profiles(partial(check, "profiles"), file, target, env)
    _applications(partial(check, "applications"), cfg, target, me)
    _local(partial(check, "local"), cfg, tmp_path)
    _host(partial(check, "host"), cfg, env, tmp_path, me, scope)
    _service(partial(check, "service"), cfg, target, me, env)
    assert not pending


def _profiles(call, file, target, env):
    call(
        "write_client_config",
        file,
        url=target,
        key="private-test",
        subject="person",
        env=env,
    )
    cfg = call("inspect_client_config", env)
    call("load_client_config", env)
    call("has_legacy_profile", file)
    pool = call("profile_pool", file)
    name, profiles = call("read_profiles", file)
    digest = call("profile_fingerprint", name, profiles[name])
    with pytest.raises((ValueError, OSError)):
        call("approve_shared", cfg, digest)
    call(
        "commit_profile_choice",
        cfg,
        pool,
        ProfileDecision("BLOCK", "cancelled", name, "local", None, None),
    )
    return cfg


def _applications(call, cfg, target, me):
    baseline = call("baseline", cfg)
    call("matches_baseline", cfg, baseline)
    row = {
        "server": target,
        "context": "a" * 64,
        "project_id": "P",
        "subject_id": "person",
        "candidate": "sample",
    }
    call("keep", cfg, row)
    call("read", cfg)
    current = call("find", cfg, target, row["context"])
    claimed = call("reserve_check", cfg, current)
    assert call("save_check", cfg, claimed, release=True)
    call("introductions", cfg, row, me)
    call("awaiting_introduction", cfg, row)
    call("claim_introduction", cfg, row)
    call("claim_welcome", cfg, row, present=False, history=False, personal=False)


def _local(call, cfg, root):
    file = call("pair_path", cfg)
    call(
        "save_pair",
        file,
        {"server": cfg.url, "verifier": "local", "context": "sample", "web": cfg.url},
    )
    call("read_pair", file)
    call("remove_pair", file)
    with call("exclusive", file):
        call("worker_alive", {})
    call("pinned", {})
    call("digest", "hello")
    call("fingerprint", "default", {"url": cfg.url, "key": "local"})
    call("device_receipt", cfg.key, "code")
    call("resolve_anchors", str(root))
    call("project_anchors", str(root), None)
    call("import_reminders", cfg, "example", None, "project")
    call("folder", str(root))
    call("links", cfg.url, None, "example")
    call("discover", str(root))
    call("device_name")
    call("user_email", str(root))
    call("user_name", str(root))
    call("sessions", cfg, "conversation")
    call("consolidation", cfg)
    call(
        "serve_review",
        "/review",
        b"",
        "private",
        active=lambda: False,
        present=lambda _: None,
        close=lambda: None,
        respond=lambda *_: {},
    )


def _host(call, cfg, env, root, me, scope):
    call("confirmed_profile", "default")
    call("connection_summary", me, scope, lambda _: False)
    call("device_name")
    call("display_name", me["subject"], lambda _: False)
    call("identified", "conversation")
    call("language", "zh", env)
    call("login_prompt", cfg.url, "challenge")
    call("notice", [], zh=False)
    call("onboarding", cfg)
    call("other_identity", cfg.url)
    call("recording_prompt", cfg, me, scope)
    call("resolve_anchors", str(root))
    call("user_email", str(root))
    call("user_name", str(root))
    # Exercise worker dispatch with already expired and stale requests.
    state = {"until": 0}
    call("launch", root / "obsolete", state, False, env)
    call("review", {"target": cfg.url, "baseline": "stale"}, env)


def _service(call, cfg, target, me, env):
    code = "abcdef" * 5
    web = "http://127.0.0.1:1"
    env = {**env, "EVEROS_CLOUD_URL": target, "EVEROS_CLOUD_WEB_URL": web}
    endpoints = call("configured_endpoints", env)
    call("request_endpoints", env, code, target, None)
    call("login_endpoints", env, target)
    call("review_revision", env, target)
    call("connection_entry", target, target, web)
    call("connection_hint", target, env)
    call("connection_input", code, target, endpoints)
    request = call(
        "resolve_access",
        code,
        endpoints,
        current=target,
        explicit=target,
        pinned=None,
        normalize_url=normalize_url,
    )
    call("bootstrap", target, "person")
    call("explicit_sign_in", "sign-in")
    call("membership_only", code)
    call("project_invitation", code)
    call("connection_request", "a4" * 16)
    call("invitation_page", web, code, {})
    call("target_label", target, me)
    call("status_fields", me)
    client = call("client", target, cfg.key)
    call("workspace", client)
    call("read_scope", client)
    call("change_scope", client, {"outside_projects": False})
    call("missing_session", {})
    call("classify_failure", EverosError("denied", status=401))
    call("workspace_failure", EverosError("denied", status=403))
    call("agent_query", message="Hello")
    for name in (
        "redact",
        "includes_invitation",
        "includes_credential",
        "query_text",
        "safe_label",
    ):
        call(name, "Hello")
    call("supports_remote_review", target)
    call("review_invitation", target, "start")
    call("review_link", "Verify", "hermes")
    call("review_problem", EverosError("unavailable", status=404))
    call("credential_status", cfg, target, verified={})
    call("preview", request, cfg, {}, inspect=True, timeout=1)
    call("exchange", target, request.access, cfg.key, {"code": code}, 1)
    grant = {"status": "joined", "subject_id": "person", "project_id": "P"}
    call(
        "verify_exchange",
        request.access,
        target,
        grant,
        cfg.key,
        timeout=1,
        verified={},
    )
    login = call("login_service", target, web, env)
    row = {
        "server": target,
        "verifier": "sample",
        "context": call("request_context", code),
        "request_id": "application",
        "subject_id": "person",
        "project_id": "P",
        "space_id": "test",
        **request.access.receipt_fields(),
    }
    call("existing_membership", target, cfg.key, code, {}, service=login)
    call("claim", target, row, cfg.key, "hermes", service=login)
    call("accepts_claim", login, row, grant, existing_key=True, pinned=False)
    call(
        "verify_grant",
        login,
        target,
        grant,
        cfg.key,
        device=True,
        timeout=1,
        verified={},
    )
    approval = call("resume_service", target, row, env)
    call("check_progress", approval, target, row, cfg.key)
    call("public", row, "pending_approval")
