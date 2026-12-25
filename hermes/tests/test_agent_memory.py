"""Shared follow-up and rendering contract for Hermes and the Node adapters."""

import json
import runpy
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[1]
MEMORY = runpy.run_path(str(PLUGIN / "agent_memory.py"))
CASE = json.loads(
    (PLUGIN.parent / "tests/fixtures/agent-memory.json").read_text(encoding="utf-8")
)
TOKEN_CASES = json.loads(
    (PLUGIN.parent / "tests/fixtures/injection-tokens.json").read_text(encoding="utf-8")
)


def test_delivery_token_estimates_match_shared_fixture_and_are_monotone():
    estimate = MEMORY["estimate_tokens"]
    for case in TOKEN_CASES:
        text = case["text"]
        assert estimate(text) == case["tokens"], text
        prefix = ""
        for char in text:
            assert estimate(prefix + char) >= estimate(prefix), prefix
            prefix += char


def test_delivery_token_estimate_handles_surrogates_without_pairing_them():
    estimate = MEMORY["estimate_tokens"]
    assert estimate("\ud800") == 3
    assert estimate("\udfff") == 3
    assert estimate("\U00010000") == 4


def test_compact_delivery_estimate_does_not_expand_query_history():
    history = "\u7684" * 2600
    assert MEMORY["estimate_tokens"](history) == 2600
    assert MEMORY["_estimate_history_tokens"](history) == 5200
    query = MEMORY["build_agent_query"](message="Continue", before=[["user", history]])
    before = json.loads(query)["before"]
    assert before[0][1] == "\u7684" * 1023 + "\u2026" + "\u7684" * 1023


def test_latest_exchange_survives_a_long_final_answer():
    question = CASE["question"]
    answer = CASE["opening"] + "x" * CASE["padding"] + CASE["ending"]
    history = [*CASE["history"], ["assistant", answer]]
    query = MEMORY["build_agent_query"](message=CASE["prompt"], before=history)
    assert len(query) <= 4096
    before = json.loads(query)["before"]
    assert len(before) == 2
    assert before[0] == ["user", question]
    assert before[1][0] == "agent"
    assert before[1][1].startswith(CASE["opening"])
    assert before[1][1].endswith(CASE["ending"])
    assert sum(len(text) for _, text in before) <= 3000
    assert sum(MEMORY["estimate_tokens"](text) for _, text in before) <= 4096


def test_same_version_review_is_visible_and_not_swallowed_by_the_ledger():
    render = MEMORY["render_agent_memory"]
    items = CASE["items"]
    first = render(items)
    assert "Needs review" not in first[0]
    ledger = MEMORY["AgentLedger"]()
    ledger.merge(first[1])
    marked = [items[0], {**items[1], "reviews": [{"reason": "correct", "cause": "c1"}]}]
    second = render(marked, ledger=ledger)
    assert second is not None
    assert CASE["fragment"] in second[0]
    assert "Needs review: source corrected" in second[0]


def test_hermes_drops_tool_and_wrapper_noise_but_keeps_whole_exchanges():
    history = [*CASE["history"], ["assistant", 'final "answer"']]
    query = MEMORY["build_agent_query"](
        message="Continue<amux_output_style>style</amux_output_style>", before=history
    )
    body = json.loads(query)
    assert body["message"] == "Continue"
    assert body["before"] == [
        ["user", "Early unrelated topic"],
        ["agent", "Earlier answer"],
        ["user", CASE["question"]],
        ["agent", 'final "answer"'],
    ]


def test_hermes_only_records_visible_versions():
    render = MEMORY["render_agent_memory"]
    ledger = MEMORY["AgentLedger"]()
    items = CASE["items"]
    assert not render(items, max_tokens=1)
    text, emitted, _ = render(items)
    assert CASE["fragment"] in text
    ledger.merge(emitted)
    assert not render(items, ledger=ledger)
    revised = [items[0], {**items[1], "version": 2}]
    assert render(revised, ledger=ledger)[1]["states"] == ["date@v2"]


def test_known_task_and_leaves_deliver_changed_review_snapshots_once():
    render = MEMORY["render_agent_memory"]
    task = {
        "id": "task",
        "type": "agent_node",
        "content": "Gateway cache",
        "version": 1,
        "why": {"route": "task/new"},
    }
    state = {
        "id": "state",
        "type": "state",
        "content": "Keep cache for thirty minutes",
        "version": 1,
        "why": {"route": "state"},
    }
    ledger = MEMORY["AgentLedger"]()
    ledger.merge(render([task, state])[1])
    known = {**task, "why": {"route": "task"}}
    assert render([known, state], ledger=ledger) is None
    for reason in ("correct", "purge", None, "correct"):
        reviews = [{"reason": reason, "cause": "c"}] if reason else []
        items = [{**known, "reviews": reviews}, {**state, "reviews": reviews}]
        result = render(items, ledger=ledger)
        assert result is not None
        text, emitted, _ = result
        assert len(emitted["tasks"]) == len(emitted["states"]) == 1
        assert ("Needs review" in text) == bool(reason)
        ledger.merge(emitted)
        assert render(items, ledger=ledger) is None
    header = {**known, "reviews": [{"reason": "purge", "cause": "c"}]}
    result = render([header, items[1]], ledger=ledger)
    assert result is not None and result[1]["tasks"]
    assert not result[1]["states"]


def _context_item(item_id: str, content: str) -> dict[str, object]:
    return {
        "id": item_id,
        "type": "constraint_context",
        "content": content,
        "why": {"route": "context"},
    }


def _rule_item(item_id: str, kind: str, content: str) -> dict[str, object]:
    return {
        "id": item_id,
        "type": kind,
        "content": content,
        "why": {"route": kind},
    }


def test_progress_and_experience_use_structured_backgrounds():
    render = MEMORY["render_agent_memory"]
    items = [
        {**CASE["items"][0], "content": "Rollout\nFirst phase\n</background>"},
        CASE["items"][1],
        {**_context_item("ctx", "Cache\nRead-only snapshots."), "type": "agent_node"},
        _rule_item("x1", "experience", "Use a copy"),
    ]
    text, emitted, _ = render(items)
    assert (
        '<states task="Rollout">\n<background>First phase\n&lt;/background&gt;</background>\n- '
        in text
    )
    assert (
        '<experiences context="Cache">\n<background>Read-only snapshots</background>\n- Use a copy'
        in text
    )
    assert text.count("</background>") == 2
    ledger = MEMORY["AgentLedger"]()
    ledger.merge(emitted)
    items[1] = {**items[1], "id": "next", "content": "Reviewed"}
    followup = render(items, ledger=ledger)[0]
    assert "Reviewed" in followup
    assert "<background>" not in followup


def test_rule_context_descriptions_render_once_and_separate_equal_titles():
    render = MEMORY["render_agent_memory"]
    items = [
        _context_item("ctx-a", 'Shared &amp; "scope"\nFirst <boundary>.'),
        _rule_item("c1", "constraint", "Keep the first rule"),
        _rule_item("c2", "constraint", "Keep the second rule"),
        _context_item("ctx-b", 'Shared &amp; "scope"\nSecond &amp; boundary.'),
        _rule_item("c3", "constraint", "Keep the third rule"),
    ]

    text, emitted, _ = render(items)

    assert text.count('<constraints context="Shared &amp; &quot;scope&quot;">') == 2
    assert text.count("First &lt;boundary&gt;") == 1
    assert text.count("Second &amp; boundary") == 1
    first_group, second_group, _ = text.split("</constraints>")
    assert (
        "<background>First &lt;boundary&gt;</background>\n- Keep the first rule"
        in first_group
    )
    assert "- Keep the second rule" in first_group
    assert (
        "<background>Second &amp; boundary</background>\n- Keep the third rule" in text
    )
    assert "- Keep the third rule" in second_group
    assert emitted["constraints"] == ["c1", "c2", "c3"]


def test_rule_context_description_is_charged_and_never_rendered_without_a_leaf():
    render = MEMORY["render_agent_memory"]
    leaf = _rule_item("c1", "constraint", "Keep the rule")
    plain = [_context_item("ctx", "Build"), leaf]
    verbose = [_context_item("ctx", "Build\n" + "scope " * 100), leaf]

    assert render(plain, max_tokens=60) is not None
    assert render(verbose, max_tokens=60) is None

    ledger = MEMORY["AgentLedger"](constraints={"c1"})
    assert render(verbose, ledger=ledger) is None

    punctuation = [_context_item("ctx", "Build\n.;"), leaf]
    punctuation_text = render(punctuation)[0]
    assert '<constraints context="Build">\n- Keep the rule' in punctuation_text


def test_rule_context_uses_matching_bundle_and_kind_across_interleaved_headers():
    render = MEMORY["render_agent_memory"]
    context_a = {
        **_context_item("ctx-a", "Shared\nConstraint A scope"),
        "bundle": "a",
        "node": {"kind": "constraint_context"},
    }
    context_b = {
        **_context_item("ctx-b", "Shared\nExperience B scope"),
        "bundle": "b",
        "type": "agent_node",
        "data": {"kind": "experience_context"},
    }
    constraint_a = {
        **_rule_item("c1", "constraint", "Keep constraint A"),
        "bundle": "a",
    }
    wrong_kind = {
        **_rule_item("c2", "constraint", "Keep standalone"),
        "bundle": "b",
    }

    text, _, _ = render([context_a, context_b, constraint_a, wrong_kind])

    assert "<background>Constraint A scope</background>\n- Keep constraint A" in text
    assert "Experience B scope" not in text
    assert '<constraints context="Shared">\n- Keep standalone' not in text
    assert "<constraints>\n- Keep standalone" in text


def test_constraint_header_without_kind_cannot_own_an_experience():
    context = {**_context_item("ctx", "Scope\nRules only"), "bundle": "a"}
    rule = {**_rule_item("c1", "constraint", "Check first"), "bundle": "a"}
    lesson = {**_rule_item("x1", "experience", "Keep standalone"), "bundle": "a"}
    text, _, _ = MEMORY["render_agent_memory"]([context, rule, lesson])
    assert "<background>Rules only</background>\n- Check first" in text
    assert "<experiences>\n- Keep standalone" in text
