"""An ordinary member's location choice is shared by native and JS assistants."""

import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

from hermes.adapters.hosts.hermes.assembly import native
from hermes.application.workspace import Workspace
from hermes.core.project.anchors import match_project_anchors
from hermes.ports.client import EverosError
import pytest


def test_two_projects_pause():
    with pytest.raises(EverosError):
        match_project_anchors(
            ["git_remote=host/x", "path=/docs"],
            [
                {"id": "A", "anchors": [{"kind": "git_remote", "value": "host/x"}]},
                {"id": "B", "anchors": [{"kind": "path", "value": "/docs"}]},
            ],
        )


def test_native_choice_is_visible_to_codex(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    root = tmp_path / "bank"
    root.mkdir()
    (root / "docs").mkdir()
    subprocess.run(["git", "init", "-q", str(root / "server")], check=True)
    project = {"id": "P", "access": "member", "name": "Bank", "anchors": []}
    me = {"subject": {"id": "alex"}, "space_id": "lab", "projects": [project]}
    client = SimpleNamespace(
        url="http://127.0.0.1:8901",
        key="test-account",
        identity=lambda: me,
        location_check=lambda **kw: None,
    )
    monkeypatch.setattr(
        type(native.service.workspace(client)), "project", lambda self, pid: project
    )
    setup = Workspace(client, me, None, ports=native)

    def apply(action, **kwargs):
        args = {"action": action, "project_id": "P", **kwargs}
        token = setup.run("everos_project_init", args, str(root))["confirm"]
        return setup.run(
            "everos_project_init",
            {**args, "confirm": token},
            str(root),
            ask=lambda *_: True,
            active=lambda: True,
        )

    assert apply("discover_local")["repositories"] == [
        {"path": "server", "status": "unlinked"}
    ]
    linked = apply("link_local", selection='["docs"]')
    assert linked["status"] == "linked"
    assert linked["locations"] == [{"path": "docs", "status": "local_link"}]
    run = """
import { loadConfig } from "./codex/hooks/scripts/lib/config.js";
import { createClient } from "./codex/hooks/scripts/lib/memory-api.js";
import { workspaceLocation } from "./codex/hooks/scripts/lib/session.js";
const config=loadConfig({HOME:process.argv[1],EVEROS_KEY:"test-account",EVEROS_URL:"http://127.0.0.1:8901"});
config.fetchImpl=async()=>Response.json({data:{pause:false}});
const result=await workspaceLocation(createClient(config),{cwd:process.argv[2],me:JSON.parse(process.argv[3])});
console.log(JSON.stringify(result.project));
"""

    def location():
        return json.loads(
            subprocess.check_output(
                [
                    "node",
                    "--input-type=module",
                    "-e",
                    run,
                    str(tmp_path),
                    str(root / "docs"),
                    json.dumps(me),
                ],
                cwd=Path(__file__).resolve().parents[2],
            )
        )

    assert location()["id"] == "P"
    unlinked = apply("unlink_local", selection='["docs"]')
    assert unlinked["status"] == "unlinked"
    assert unlinked["locations"] == [{"path": "docs", "status": "unlinked"}]
    assert location() is None


def test_system_path_alias_cannot_hide_a_conflicting_project(tmp_path):
    root = str(tmp_path.resolve())
    alias = root.removeprefix("/private") if root.startswith(("/private/var/", "/private/tmp/")) else root
    locations = ["path=" + root]
    projects = [{"id": "P", "anchors": [{"kind": "path", "value": alias}]}]
    assert match_project_anchors(locations, projects) == ("P", None)
    projects.append({"id": "Q", "anchors": [{"kind": "path", "value": root}]})
    with pytest.raises(EverosError):
        match_project_anchors(locations, projects)
