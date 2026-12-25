"""One independent table for all installed JS packages and native Hermes."""

import json
import subprocess
from pathlib import Path

from hermes.core.memory.scope import recording_block, verified_projects
from hermes.core.onboarding.decisions import recording_choice
from hermes.ports.interaction import Choice
from hermes.ports.memory import ControlBlockedError
from compat.client_config import ASSISTANTS

PLUGINS = Path(__file__).resolve().parents[2]
HOSTS = [host for host in ASSISTANTS if host != "hermes"]
RUN = """
import { readFileSync } from "node:fs";
const [hosts, inputs] = JSON.parse(readFileSync(0, "utf8"));
const results = {};
for (const host of hosts) {
  const { recordingChoice } = await import("./" + host + "/hooks/scripts/lib/connection-policy.js");
  results[host] = inputs.map(args => recordingChoice(...args));
}
console.log(JSON.stringify(results));
"""


def test_recording_choices_across_installed_plugins() -> None:
    """The decision precedes service I/O, including the proof recheck."""
    off = {"outside_projects": False, "project_modes": {}}
    on = {"outside_projects": True, "project_modes": {}}
    personal = "outside_projects"
    cases: list[
        tuple[str, dict[str, object], Choice | None, bool, str, str, str, bool]
    ] = [
        (personal, {}, None, False, "BLOCK", "unverified", "", False),
        (
            personal,
            {"outside_projects": False, "project_modes": {"": "collab"}},
            "accept",
            True,
            "BLOCK",
            "unverified",
            "",
            False,
        ),
        (
            "writable_projects",
            on,
            None,
            False,
            "BLOCK",
            "unverified",
            "",
            False,
        ),
        (personal, off, None, False, "ASK_USER", "account_setting", personal, True),
        (personal, on, "cancel", True, "BLOCK", "cancelled", personal, False),
        (personal, on, "timed_out", True, "BLOCK", "timed_out", personal, False),
        (personal, on, "busy", True, "BLOCK", "busy", personal, False),
        (personal, on, "unanswered", True, "BLOCK", "unanswered", personal, False),
        (personal, off, "changed", True, "BLOCK", "changed", personal, True),
        (personal, off, "accept", False, "BLOCK", "changed", personal, True),
        (personal, on, "accept", True, "COMMIT", "confirmed", personal, False),
        (personal, off, "accept", True, "COMMIT", "confirmed", personal, True),
    ]
    inputs = [row[:4] for row in cases]
    output = subprocess.run(
        ["node", "--input-type=module", "-e", RUN],
        text=True,
        input=json.dumps([HOSTS, inputs]),
        capture_output=True,
        cwd=PLUGINS,
        timeout=30,
        check=True,
    )
    js = json.loads(output.stdout)
    for index, case in enumerate(cases):
        setting, scope, choice, current, action, reason, field, value = case
        expected = {
            "action": action,
            "reason": reason,
            "setting": field,
            "value": value,
            "update": {field: value} if action == "COMMIT" else {},
        }
        step = recording_choice(setting, scope, choice=choice, current=current)
        assert {**vars(step), "update": step.update} == expected
        for host in HOSTS:
            assert js[host][index] == expected, (host, setting, action)


def test_partial_or_conflicting_membership_cannot_authorize_capture() -> None:
    """Exercise the actual record decision in each standalone JS package."""
    scope = {"outside_projects": True, "project_modes": {}}
    writable = {"id": "A", "access": "member"}
    viewer = {"id": "A", "access": "viewer"}
    valid = {"subject": {"id": "member"}, "projects": [writable]}
    incomplete = [
        {"has_more": True},
        {"next_cursor": "next"},
        {"projects": [writable, viewer]},
        {"projects": [viewer, writable]},
        {"projects": [writable, writable]},
        {"projects": [writable, None]},
        {"projects": [writable, {"id": "B", "access": "invalid"}]},
        {"projects": [writable, {"id": "   ", "access": "member"}]},
        {"projects": None},
        {"management": True},
        {"subject": {}},
    ]
    inputs = [
        valid,
        {**valid, "projects": [viewer]},
        {**valid, "projects": []},
        {**valid, "has_more": False, "next_cursor": None},
        *({**valid, **patch} for patch in incomplete),
    ]
    expected = [[None, None], ["read_only", None], ["read_only", None], [None, None]]
    expected += [["identity", "identity"] for _ in incomplete]
    python_results = []
    for identity in inputs:
        try:
            projects = verified_projects(identity)
            python_results.append(
                [recording_block(scope, projects, pid) for pid in ("A", None)]
            )
        except ControlBlockedError:
            python_results.append(["identity", "identity"])
    assert python_results == expected
    script = """
import {readFileSync} from 'node:fs';
const [hosts, inputs, scope] = JSON.parse(readFileSync(0,'utf8'));
const output = {};
for (const host of hosts) {
  const { recordingBlock } = await import('./' + host + '/hooks/scripts/lib/connection-policy.js');
  output[host] = inputs.map(me => ['A',null].map(id => recordingBlock(scope,me,id)));
}
console.log(JSON.stringify(output));
"""
    run = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=PLUGINS,
        text=True,
        input=json.dumps([HOSTS, inputs, scope]),
        capture_output=True,
        timeout=30,
        check=True,
    )
    assert json.loads(run.stdout) == {host: expected for host in HOSTS}
