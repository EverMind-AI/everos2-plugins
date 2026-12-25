"""Audit all native command, worker, hook and tool entry points, including imports in functions."""

from __future__ import annotations

import ast
import sys
from importlib.util import resolve_name
from pathlib import Path

ROOT = Path(__file__).parents[1]
HOSTS = ROOT / "adapters/hosts"


def _imports(path: Path):
    package = ".".join(("plugin", *path.parent.relative_to(ROOT).parts))
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.ImportFrom):
            module = resolve_name("." * node.level + (node.module or ""), package)
            yield module
            for alias in node.names:
                yield module + "." + alias.name
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield alias.name


def _host_dependency_allowed(name: str) -> bool:
    # A facade can hide the same concrete client behind a different name.
    for prefix in ("hermes", "hermes"):
        if name == prefix or name.startswith(prefix + "."):
            name = "plugin" + name[len(prefix) :]
            break
    if name != "plugin" and not name.startswith("plugin."):
        return True
    if name in {"plugin.assembly", "plugin.assembly.local", "plugin.assembly.service"}:
        return True
    return any(
        name == package or name.startswith(package + ".")
        for package in (
            "plugin.adapters.hosts",
            "plugin.core",
            "plugin.application",
            "plugin.ports",
        )
    )


def test_every_host_uses_bound_service_and_store_interfaces():
    bad = {
        (path.relative_to(ROOT).as_posix(), name)
        for path in HOSTS.rglob("*.py")
        for name in _imports(path)
        if not _host_dependency_allowed(name)
    }
    assert not bad, sorted(bad)


def test_host_cannot_reach_concrete_dependencies_through_legacy_names():
    for module in (
        "plugin.client",
        "plugin.service",
        "hermes.profile_store",
        "hermes.client.Everos2Client",
        "plugin.assembly.config",
        "plugin.adapters.services",
        "plugin.infra",
    ):
        assert not _host_dependency_allowed(module), module


def test_only_network_infrastructure_opens_http_connections():
    bad = set()
    for path in ROOT.rglob("*.py"):
        if "tests" not in path.relative_to(ROOT).parts:
            if path in (ROOT / "infra/http.py", ROOT / "infra/loopback.py"):
                continue
            for name in _imports(path):
                if path == ROOT / "infra/git.py" and name == "socket":
                    # The local machine label uses socket.gethostname only.
                    calls = [
                        n.attr
                        for n in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
                        if isinstance(n, ast.Attribute)
                        and isinstance(n.value, ast.Name)
                        and n.value.id == "socket"
                    ]
                    assert calls == ["gethostname"]
                    continue
                if name.startswith(
                    (
                        "socket",
                        "http.server",
                        "http.client",
                        "urllib.request",
                        "requests",
                        "httpx",
                    )
                ):
                    bad.add(path.name)
    assert not bad, sorted(bad)


_SESSION_KEYS = {
    "upload",
    "privacy_gen",
    "resume_at",
    "connection_since",
    "await_next",
    "target_paused",
    "notified",
    "project_id",
    "destination",
}
_DIRECT_EFFECTS = {
    "client",
    "Everos2Client",
    "commit_profile_choice",
    "write_client_config",
    "save",
    "save_pair",
    "remove_pair",
    "review_invitation",
    "unlink",
    "write_bytes",
    "write_text",
    "inherit",
    "web_login",
}


def _transport_code(node: ast.AST) -> bool:
    if not isinstance(node, ast.Compare):
        return False
    exprs = [node.left, *node.comparators]
    status = any(
        isinstance(x, ast.Attribute)
        and x.attr == "status"
        or isinstance(x, ast.Call)
        and isinstance(x.func, ast.Name)
        and x.func.id == "getattr"
        and len(x.args) > 1
        and isinstance(x.args[1], ast.Constant)
        and x.args[1].value == "status"
        for x in exprs
    )
    return status and any(
        isinstance(x, ast.Constant) and type(x.value) is int and 100 <= x.value < 600
        for x in ast.walk(node)
    )


def _host_effect(node: ast.AST) -> str | None:
    if (
        isinstance(node, ast.Subscript)
        and isinstance(node.ctx, (ast.Store, ast.Del))
        and isinstance(node.slice, ast.Constant)
        and node.slice.value in _SESSION_KEYS
    ):
        return str(node.slice.value)
    if isinstance(node, ast.Call):
        name = getattr(node.func, "attr", None) or getattr(node.func, "id", None)
        if name in _DIRECT_EFFECTS:
            return name
        if name == "update" and any(k.arg in _SESSION_KEYS for k in node.keywords):
            return "policy update"
    return None


def test_hosts_do_not_mutate_session_policy_or_interpret_transport_status():
    bad = []
    for layer in (HOSTS, ROOT / "core", ROOT / "application"):
        for path in layer.rglob("*.py"):
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                if _transport_code(node):
                    bad.append((path.name, node.lineno, "HTTP"))
                if layer == HOSTS and (operation := _host_effect(node)):
                    bad.append((path.name, node.lineno, operation))
    assert not bad, bad


def test_backward_compatible_helpers_cannot_bypass_the_policy():
    for previous in (
        "client = service.client(url, key)",
        'state["upload"] = False',
        'state["privacy_gen"] += 1',
        "state.update(resume_at=0)",
        "controls.save(state)",
        "profiles.commit_profile_choice(cfg,pool,decision)",
        "child.inherit(parent)",
        "error.status != 404",
        'getattr(error,"status",None) == 401',
        "403 == error.status",
    ):
        assert any(
            _host_effect(node) or _transport_code(node)
            for node in ast.walk(ast.parse(previous))
        ), previous


def test_native_off_flows_through_decision_and_locked_storage(tmp_path, monkeypatch):
    from hermes import EverosMemoryProvider

    for name in ("EVEROS_KEY", "EVEROS_URL", "EVEROS_PROFILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("EVEROS_AUTH__CLIENT_CONFIG", str(tmp_path / "client.json"))
    monkeypatch.setenv("HOME", str(tmp_path))
    provider = EverosMemoryProvider()
    calls = []

    def record(frame, event, arg):
        if event == "call" and frame.f_globals.get("__name__", "").startswith(
            "hermes."
        ):
            calls.append((frame.f_globals["__name__"], frame.f_code.co_name))

    saved = sys.getprofile()
    try:
        sys.setprofile(record)
        reply = provider.run_command("off", "", session_id="isolated-off")
    finally:
        sys.setprofile(saved)

    assert "upload is off" in reply
    expected = [
        ("adapters.hosts.hermes.commands", "run_command"),
        ("application.commands", "run_session_command"),
        ("application.controls", "update_controls"),
        ("infra.session_controls", "locked"),
        ("core.memory.controls", "transition"),
        ("infra.session_controls", "save"),
        ("application.session", "seal_after_off"),
    ]
    order = iter(calls)
    for module, operation in expected:
        assert any(
            mod.endswith("." + module) and name == operation for mod, name in order
        ), (module, operation)
    assert not any(name.endswith(".infra.http") for name, _ in calls)
    assert not EverosMemoryProvider()._controls("isolated-off").read()["upload"]


def test_compression_and_switch_notice_preserve_privacy_across_reloads(tmp_path):
    from hermes.adapters.hosts.hermes.assembly import native
    from hermes.application.controls import (
        claim_switch_notice,
        restore_session,
        update_controls,
    )
    from hermes.ports.client import ClientConfig

    cfg = ClientConfig(None, None, None, "default", tmp_path / "client.json")

    def missing_history():
        raise OSError("unavailable")

    controls = restore_session(native.local, cfg, "private", missing_history)
    state = controls.read()
    assert not state["upload"] and state["await_next"]
    child = restore_session(native.local, cfg, "compressed", lambda: ["private"])
    assert not child.read()["upload"]
    _, gen = update_controls(child, "on")
    with child.locked() as active:
        active["destination"] = "personal"
        child.save(active)
    other = ClientConfig(
        "http://127.0.0.1:1", "test", "other", "default", cfg.client_config
    )
    switched = native.local.sessions(other, "compressed")
    assert update_controls(switched, "on") == ("switch_required", gen + 1)
    assert claim_switch_notice(switched)
    assert not claim_switch_notice(native.local.sessions(other, "compressed"))
    assert not controls.read()["upload"]


def test_private_browser_link_stays_bound_to_its_assistant():
    from hermes.assembly import service

    url = "http://127.0.0.1:8000/plugins/join#pair=hermes." + "1" * 64
    assert service.review_link("details\n" + url + "\n", "hermes") == url
    assert service.review_link(url, "another") is None
    assert service.review_link(url + "&unknown=1", "hermes") is None
    assert not service.review_link("https://example.invalid/", "hermes")


def test_decisions_and_workflows_never_read_local_files_directly():
    file_operations = {
        "exists",
        "is_file",
        "is_dir",
        "mkdir",
        "unlink",
        "read_text",
        "read_bytes",
        "write_text",
        "write_bytes",
        "resolve",
        "open",
        "stat",
        "lstat",
    }
    for layer in ("application", "core"):
        for path in (ROOT / layer).rglob("*.py"):
            tree = ast.parse(path.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.Call):
                    name = getattr(node.func, "attr", None) or getattr(
                        node.func, "id", None
                    )
                    assert name not in file_operations, (path, node.lineno, name)


def test_original_profile_helper_and_project_constructor_remain_available():
    from inspect import signature

    from hermes import Workspace, client, profiles, workspace
    from hermes.adapters.hosts.hermes import connection_summary
    from hermes.adapters.hosts.hermes import profiles as host_profiles

    assert profiles.use_chinese is connection_summary.use_chinese
    signature(client.redeem_invite).bind(
        raw_code="invitation", review=True, confirm_project=None
    )
    assert workspace.Workspace is Workspace
    assert profiles._verify_default is host_profiles._verify_default
    signature(profiles._verify_default).bind(None, {})
    signature(Workspace).bind(None, {}, None)
