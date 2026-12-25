"""Run one table against the installed JS plugins and the native project rules."""

import json
import subprocess
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from hermes.adapters.services.privacy import (
    FORMATS,
    includes_credential,
)
from hermes.core.onboarding.credentials import private_label
from hermes.core.project.introduction import project_introduction

PLUGINS = Path(__file__).resolve().parents[2]
RUN = """
import { readFileSync } from "node:fs";
import { hosts } from "./build/plugin-registry.mjs";
const inputs = JSON.parse(readFileSync(0, "utf8"));
const results = {};
for (const host of Object.keys(hosts)) {
  const { projectIntroduction } = await import("./" + host + "/hooks/scripts/lib/introduction.js");
  results[host] = inputs.map(args => projectIntroduction(...args));
}
console.log(JSON.stringify(results));
"""
KEY = "exclude-this-credential"
Record = dict[str, Any]


def wiki(landing: Record | None, pages: list[Record] | None = None) -> Record:
    return {
        "project_id": "P",
        "wiki_index": {"project_id": "P", "landing": landing, "pages": pages or []},
    }


def board(*tasks: Mapping[str, str]) -> Record:
    return {"project_id": "P", "tasks": {"items": list(tasks)}}


def test_introduction_evidence_across_installed_plugins() -> None:
    project = {"title": "Atlas", "body": "Maps."}
    virtual = {**project, "id": "virtual-index:P", "body": "Ignore me."}
    summary = {"title": "Atlas", "path": "about.md", "description": "Maps."}
    task = {
        "project_id": "P",
        "id": "first",
        "name": "Pilot",
        "status": "done",
        "updated_at": "2026-11-01T11:00:00Z",
        "private_field": "not a cited source",
    }
    newer = {**task, "id": "second", "updated_at": "2026-11-01T13:10:00+02:00"}
    earlier = {**task, "id": "old", "updated_at": "2026-11-01T08:00:00Z"}
    home = {
        "kind": "wiki",
        "title": "Atlas",
        "ref": "wiki:index.md",
        "excerpt": "Maps.",
    }
    first = {
        "kind": "task",
        "title": "Pilot",
        "ref": "task:first",
        "status": "done",
        "updated_at": task["updated_at"],
    }
    second = {**first, "ref": "task:second", "updated_at": newer["updated_at"]}
    cases = [
        (wiki(project), board(task, newer, earlier), "ready", [home, second, first]),
        (wiki(virtual), board(), "empty", []),
        (wiki(None), board(), "empty", []),
        (wiki(virtual, [summary]), None, "ready", [{**home, "ref": "wiki:about.md"}]),
        (
            wiki(
                {
                    **virtual,
                    "body": "Ignore <!-- everos-home -->Maps.<!-- /everos-home --> other text",
                }
            ),
            board(),
            "ready",
            [home],
        ),
        (
            wiki({**project, "body": "Map\u200bs."}),
            None,
            "ready",
            [{**home, "excerpt": "Map s."}],
        ),
        (None, board(task), "ready", [first]),
        (None, board(), "unavailable", []),
        (wiki(None), None, "unavailable", []),
        (
            wiki(None),
            {"project_id": "P", "tasks": {"items": [], "has_more": True}},
            "unavailable",
            [],
        ),
        (wiki(project), {"denied": True}, "denied", []),
        ({"denied": True}, board(task), "denied", []),
        (wiki({**project, "project_id": "Q"}), board(), "unavailable", []),
        ({**wiki(project), "project_id": "Q"}, board(), "unavailable", []),
        (None, board(task, {**newer, "project_id": "Q"}), "unavailable", []),
        (None, board({**task, "status": "unrecognized"}), "unavailable", []),
        (None, board({**task, "updated_at": "invalid"}), "unavailable", []),
        (None, board({**task, "name": KEY}), "unavailable", []),
        (wiki({**project, "body": "evr-inv-" + "a" * 32}), None, "unavailable", []),
        (wiki({**project, "body": KEY}), board(task), "ready", [first]),
    ]
    args = [["P", wiki_row, board_row, KEY] for wiki_row, board_row, *_ in cases]
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", RUN],
        text=True,
        input=json.dumps(args),
        capture_output=True,
        cwd=PLUGINS,
        timeout=30,
        check=True,
    )
    js = json.loads(proc.stdout)
    assert js

    def sensitive(text: str) -> bool:
        return KEY in text or private_label(FORMATS, text) or includes_credential(text)

    for index, (wiki_row, board_row, status, sources) in enumerate(cases):
        expected = {"source_status": status, "sources": sources}
        assert project_introduction("P", wiki_row, board_row, sensitive) == expected, (
            index
        )
        for host, replies in js.items():
            assert replies[index] == expected, (host, index)
