"""Guard native distribution, dependency direction and session isolation."""

from __future__ import annotations

import ast
import shutil
import subprocess
import sys
from importlib.util import resolve_name
from pathlib import Path

import pytest

from hermes.core.connection.sessions import next_engine_session_id
from hermes.core.history.reconciliation import message_aliases
from hermes.core.memory.rotation import next_attempt
from hermes.core.memory.scope import recording_block
from hermes.core.project.destination import (
    initial_destination,
    may_recheck_original,
)
from hermes.core.tools.routing import bind_call, retry_denial

PLUGIN = Path(__file__).resolve().parents[1]


def test_dependency_direction() -> None:
    """Both package imports and direct worker entry points must remain standalone."""
    layers = {
        "ports": ("ports",),
        "application": ("application", "core", "ports"),
        "core": ("core", "ports"),
        "infra": ("infra", "compat", "profile_store", "core", "ports"),
        "compat": ("compat", "infra", "core", "ports"),
        "adapters/services": ("adapters.services", "infra", "core", "ports"),
    }
    for layer, allowed in layers.items():
        for path in sorted((PLUGIN / layer).rglob("*.py")):
            rel = path.relative_to(PLUGIN)
            package = ".".join(("plugin", *rel.parent.parts))
            tree = ast.parse(path.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.level:
                    names = (
                        [node.module] if node.module else [a.name for a in node.names]
                    )
                    for name in names:
                        module = resolve_name("." * node.level + name, package)
                        dep = module.removeprefix("plugin.")
                        assert any(
                            dep == root or dep.startswith(root + ".")
                            for root in allowed
                        ), (rel, node.lineno, dep)
                elif isinstance(node, ast.Import | ast.ImportFrom):
                    names = (
                        [node.module or ""]
                        if isinstance(node, ast.ImportFrom)
                        else [a.name for a in node.names]
                    )
                    for name in names:
                        assert name.split(".")[0] in sys.stdlib_module_names, (
                            rel,
                            name,
                        )
                        if layer in ("ports", "core", "application"):
                            assert name not in (
                                "socket",
                                "subprocess",
                                "urllib.request",
                                "http.client",
                            ), (rel, name)


def test_native_plugin_loads_alone_without_node_or_checkout(tmp_path: Path) -> None:
    isolated = tmp_path / "only-this-plugin"
    home = tmp_path / "empty-home"
    home.mkdir()
    shutil.copytree(
        PLUGIN,
        isolated,
        ignore=shutil.ignore_patterns("__pycache__", "tests", "node_modules"),
    )
    subprocess.run(
        [
            sys.executable,
            "-ISB",
            "-c",
            """
import importlib.util, os, sys
from pathlib import Path
from types import SimpleNamespace

saved = sys.path.copy()
spec = importlib.util.spec_from_file_location("local_plugin", Path("__init__.py").resolve())
plugin = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = plugin
spec.loader.exec_module(plugin)
loaded = []
ctx = SimpleNamespace(register_memory_provider=loaded.append)
plugin.register(ctx)
plugin.register(ctx)
first, second = loaded
assert first._lock is not second._lock
assert first._opened_sessions is not second._opened_sessions
offline = {item["name"] for item in first.get_tool_schemas()}
assert {"everos_join", "everos_status"} <= offline
os.environ.update(EVEROS_URL="https://service.invalid", EVEROS_KEY="test-credential")
assert offline < {item["name"] for item in second.get_tool_schemas()}
assert second.system_prompt_block()
assert sys.path == saved
assert not list(Path.home().rglob("client.json"))
""",
        ],
        cwd=isolated,
        env={"HOME": str(home), "PATH": ""},
        check=True,
        timeout=15,
    )


def test_cross_project_read_never_sends_current_context() -> None:
    kwargs = dict(
        own_session="current-session",
        has_session=True,
        opened=True,
        known=True,
        project="first",
    )
    state = {"destination": "auto"}
    args = {"project_id": "second"}
    read = bind_call("board", args, state, **kwargs)
    assert read.omit_workspace and not read.denial and read.arguments == args
    assert bind_call("task", args, state, **kwargs).denial
    assert bind_call("board", {**args, "session": "foreign"}, state, **kwargs).denial
    assert bind_call("board", {}, state, **kwargs).arguments == {
        "project_id": "first",
        "session": "current-session",
    }
    assert retry_denial("first", "current", "second")
    assert retry_denial(None, "second", "first")
    assert retry_denial("first", "first", "first") is None


def test_personal_recall_never_attaches_an_unconfirmed_session() -> None:
    options = dict(
        own_session="s", has_session=True, opened=True, known=False, project=None
    )
    state = {"destination": "personal"}
    assert bind_call("memory_search", {}, state, **options).arguments == {}
    confirmed = {**state, "personal_confirmed": True}
    call = bind_call("memory_search", {}, confirmed, **options)
    assert call.arguments == {"caller_session_id": "s"}


def test_reconcile_repeated_content_by_occurrence_and_actor() -> None:
    def message(key: str, actor: str = "alice") -> dict[str, str]:
        return {"message_id": key, "role": "user", "sender_id": actor, "content": "ok"}

    local = [message(key) for key in ("a", "b", "c", "d")]
    remote = [message("old-1"), message("other", "bob"), message("a"), message("old-2")]
    assert message_aliases(local, remote, {}) == {"b": "old-1", "c": "old-2"}


def test_rotation_rejects_suffixes_from_an_unrelated_session() -> None:
    assert next_attempt("first-r9", "first-r9") == 2
    assert next_attempt("first", "second-r9") == 2
    base = "x" * 64
    assert next_attempt(base, next_engine_session_id(base, 9)) == 10


def test_unknown_project_is_distinct_from_personal_or_paused() -> None:
    assert initial_destination({"destination": "auto"}, False, None) == (False, None)
    assert initial_destination({"destination": "personal"}, True, "old") == (True, None)
    state = {
        "destination": "auto",
        "sent": [],
        "pending": [],
        "recording_hashes": ["original"],
        "rebaseline": True,
    }
    assert may_recheck_original(state, True, None)
    for pause in ("paused", "unknown"):
        assert not may_recheck_original({**state, "recording_pause": pause}, True, None)


@pytest.mark.parametrize(
    ("access", "modes", "reason"),
    [
        ("member", {}, None),
        ("admin", {"known": "off"}, "project_off"),
        ("member", {"known": "readonly"}, "read_only"),
        ("viewer", {}, "read_only"),
        ("viewer", {"known": "collab"}, "read_only"),
        ("viewer", {"known": "off"}, "project_off"),
    ],
)
def test_outside_opt_in_never_overrides_project_scope(
    access: str, modes: dict[str, str], reason: str | None
) -> None:
    scope = {"outside_projects": True, "project_modes": modes}
    assert recording_block(scope, [], None) is None
    assert recording_block(scope, [], "known") == "read_only"
    projects = [{"id": "known", "access": access}]
    assert recording_block(scope, projects, "known") == reason


def test_native_workflows_do_not_bypass_injected_dependencies() -> None:
    """The application must not install a host, including through default arguments."""
    import inspect

    from hermes.application.workspace import Workspace

    assert (
        inspect.signature(Workspace).parameters["ports"].default
        is inspect.Parameter.empty
    )
    workflows = set()
    for path in sorted((PLUGIN / "application").glob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for ref in ast.walk(tree):
            if isinstance(ref, (ast.Name, ast.alias)):
                name = ref.id if isinstance(ref, ast.Name) else ref.name
                assert name != "native", (path, ref.lineno)
        for node in tree.body:
            if not isinstance(node, ast.FunctionDef) or not node.name.startswith(
                "run_"
            ):
                continue
            workflows.add(node.name)
            assert node.args.posonlyargs[0].arg == "ports", (path, node.lineno)
    assert {
        "run_redeem_invite",
        "run_resume_applications",
        "run_choose_recording",
        "run_welcome",
        "run_assign_project",
        "run_claim_application",
    } <= workflows


def test_no_wire_literals_in_generic_host_tools() -> None:
    """Service prompts and route syntax cannot re-enter the generic tool dispatcher."""
    root = PLUGIN / "adapters" / "hosts" / "hermes"
    for filename in (
        "join_cli.py",
        "tools.py",
        "schemas.py",
        "mcp.py",
        "join_tool.py",
        "status.py",
    ):
        path = root / filename
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                for literal in (
                    "evr-inv-",
                    "evk_",
                    "cloud for explicit",
                    "/api/v3/",
                    "Calling session not found",
                ):
                    assert literal not in node.value, (filename, node.lineno, literal)
