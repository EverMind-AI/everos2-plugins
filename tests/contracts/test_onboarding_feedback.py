"""Exercise the same visible outcomes in every distributed implementation."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

from hermes.adapters.hosts.hermes.onboarding_feedback import onboarding_feedback

ROOT = Path(__file__).resolve().parents[2]
RUN = """
import { readFileSync } from "node:fs";
import { hosts } from "./build/plugin-registry.mjs";
const cases = JSON.parse(readFileSync(0, "utf8"));
const results = {};
for (const host of Object.keys(hosts)) {
  const { statusFeedback } = await import("./" + host + "/hooks/scripts/lib/onboarding-feedback.js");
  results[host] = cases.map(([value, zh, answer]) => statusFeedback(value, zh, undefined, answer));
}
console.log(JSON.stringify(results));
"""


def test_shared_feedback_never_replays_diagnostics_or_a_stale_action() -> None:
    console = "https://example.org/console"
    states = [
        {"connection": value}
        for value in (
            "not_configured", "management", "needs_confirmation", "pending_approval",
            "rejected", "revoked", "cancelled", "local", "target_paused", "key_limit",
            "not_authorized", "unverified",
        )
    ]
    states.extend([
        {"connection": "pending", "stage": "awaiting_confirmation"},
        {"connection": "unverified", "stage": "confirmation_timeout", "console_url": console},
        {"connection": "not_authorized", "stage": "confirmation_expired", "console_url": console},
        {"connection": "unverified", "stage": "confirmation_timeout", "console_url": console + "#private"},
        {"connection": "verified", "pairing": {"connection": "pending", "stage": "awaiting_confirmation"}},
        {"connection": "verified", "stage": "future_state"},
    ])
    cases = [
        (dict(state, next="private", message="private", hooks="private", capture="private"), zh, answer)
        for state in states for zh in (True, False)
        for answer in (None, "clicked", "not_clicked")
    ]
    expected = []
    for value, zh, answer in cases:
        args = {"confirmation": answer} if answer else {}
        result = onboarding_feedback("everos_status", value, args, zh=zh)
        result.pop("ok")
        assert "private" not in json.dumps(result)
        assert result["message"]
        if value.get("stage") == "confirmation_timeout":
            assert "expired" not in result["message"] and "过期" not in result["message"]
            assert (console in json.dumps(result)) == (
                answer == "not_clicked" and value["console_url"] == console
            )
            if answer is None:
                assert result["message"].endswith(("?", "？"))
        if value.get("pairing") or value.get("stage") == "future_state":
            assert result["connection"] != "verified"
        expected.append(result)
    actual = json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e", RUN], cwd=ROOT, input=json.dumps(cases), text=True
    ))
    assert actual
    for host, results in actual.items():
        assert results == expected, host
