"""Pin the decision *before* any host, login or exchange can run."""

from __future__ import annotations

import json
import subprocess
from dataclasses import asdict
from pathlib import Path

from hermes.core.connection.selection import (
    ConnectionFacts,
    decide_connection,
)

PLUGINS = Path(__file__).resolve().parents[2]
RUN = """
import { readFileSync } from "node:fs";
import { hosts } from "./build/plugin-registry.mjs";
const cases = JSON.parse(readFileSync(0, "utf8"));
const results = {};
for (const host of Object.keys(hosts)) {
  const { connectionDecision } = await import("./" + host + "/hooks/scripts/lib/connection-policy.js");
  results[host] = cases.map(connectionDecision);
}
console.log(JSON.stringify(results));
"""


def test_connection_outcomes_across_installed_plugins() -> None:
    base = {"saved": "A", "target": "A", "has_key": True}
    cases = [
        ({}, "BLOCK", "identity_required", "verify", "none"),
        ({"credential": "verified"}, "REUSE", "verified", "reuse", "assistant"),
        (
            {"credential": "verified", "current": False},
            "BLOCK",
            "changed",
            "blocked",
            "none",
        ),
        ({"credential": "unverified"}, "BLOCK", "unverified", "blocked", "none"),
        (
            {"credential": "pending_approval"},
            "BLOCK",
            "pending_approval",
            "blocked",
            "none",
        ),
        ({"credential": "management"}, "BLOCK", "management", "blocked", "none"),
        (
            {"credential": "rejected", "browser_pair": True},
            "ASK_USER",
            "sign_in",
            "pair",
            "assistant",
        ),
        ({"target": "B"}, "BLOCK", "different_target", "blocked", "none"),
        (
            {"target": "B", "can_choose": True},
            "ASK_USER",
            "different_target",
            "choose",
            "assistant",
        ),
        ({"pending": True}, "BLOCK", "pending_choice", "blocked", "none"),
        (
            {"has_key": False, "target": None},
            "BLOCK",
            "missing_target",
            "blocked",
            "none",
        ),
        (
            {"invitation": True, "requires_review": True},
            "BLOCK",
            "preview_required",
            "review",
            "none",
        ),
        (
            {"invitation": True, "requires_review": True, "reviewed": True},
            "COMMIT",
            "verified_invitation",
            "redeem",
            "membership",
        ),
        (
            {"invitation": True, "reviewed": True, "current": False},
            "BLOCK",
            "changed",
            "blocked",
            "none",
        ),
        (
            {"invitation": True, "browser_pair": True},
            "ASK_USER",
            "sign_in",
            "pair",
            "assistant",
        ),
        (
            {"has_key": False, "invitation": True},
            "COMMIT",
            "requested",
            "redeem",
            "assistant",
        ),
    ]
    js_names = {
        "has_key": "hasKey",
        "can_choose": "canChoose",
        "browser_pair": "browserPair",
        "requires_review": "requiresReview",
    }
    inputs, expected = [], []
    for patch, action, reason, step, scope in cases:
        values = {**base, **patch}
        inputs.append({js_names.get(k, k): v for k, v in values.items()})
        want = dict(
            action=action,
            reason=reason,
            next=step,
            scope=scope,
            target=values["target"],
        )
        decision = decide_connection(ConnectionFacts(**values))
        assert asdict(decision) == want
        choices = [step, "cancel"] if action == "ASK_USER" else []
        assert list(decision.choices) == choices
        if choices:
            want["choices"] = choices
        expected.append(want)
    run = subprocess.run(
        ["node", "--input-type=module", "-e", RUN],
        cwd=PLUGINS,
        input=json.dumps(inputs),
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    outputs = json.loads(run.stdout)
    assert {
        "codex",
        "claude-code",
        "cursor",
        "antigravity",
        "opencode",
        "pi",
        "dsh",
    } <= outputs.keys()
    for host, decisions in outputs.items():
        assert decisions == expected, host
