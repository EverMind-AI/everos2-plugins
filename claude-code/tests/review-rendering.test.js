import test from "node:test";
import assert from "node:assert/strict";

const hosts = ["claude-code", "codex", "cursor", "antigravity", "opencode", "pi", "dsh"];
const review = (reason) => ({ reason, cause: "changed-source", at: "2026-12-16T00:00:00Z" });
const memory = { id: "m1", type: "fact", content: "The cache lasts 30 minutes.", version: 1, source: {} };

for (const host of hosts) {
  test(`${host}: current content stays visible with a review notice in all recall shapes`, async () => {
    const { render } = await import(`../../${host}/hooks/scripts/lib/render.js`);
    assert.doesNotMatch(render([memory]).block, /Needs review/);
    const forgotten = { ...review("correct"), note: "upstream_memory_forgotten" };
    assert.match(render([{ ...memory, reviews: [forgotten] }]).block, /\[Needs review: source removed\]/);
    for (const reason of ["purge", "correct"]) {
      const flagged = { ...memory, reviews: [review(reason)] };
      const output = render([flagged]).block;
      assert.match(output, /The cache lasts 30 minutes/);
      assert.match(output, reason === "purge" ? /Needs review: source removed/ : /Needs review: source corrected/);
      const hit = { type: "memory", id: "m1", memory: flagged };
      assert.match(render([], null, { collab: [hit] }).block, /Needs review/);
    }
    const hit = { type: "item", id: "i1", item: { kind: "fact", value: memory.content, tags: { needs_review: { reason: "changed" } } } };
    assert.match(render([], null, { collab: [hit] }).block, /Needs review/);
  });

  test(`${host}: same-version review changes are delivered through the structured ledger`, async () => {
    const { renderAgentMemory } = await import(`../../${host}/hooks/scripts/lib/agent-memory.js`);
    const task = { id: "task", type: "agent_node", content: "Cache", why: { route: "task/new" } };
    const state = { ...memory, type: "state", why: { route: "state" } };
    const first = renderAgentMemory([task, state]);
    const next = renderAgentMemory([task, { ...state, reviews: [review("correct")] }], { ledger: first.emitted });
    assert.ok(next);
    assert.match(next.text, /The cache lasts 30 minutes/);
    assert.match(next.text, /Needs review: source corrected/);
    assert.ok(next.tokens <= 6000);
  });
}

for (const host of hosts) {
  test(`${host}: duplicate team text retains its review qualification`, async () => {
    const { render } = await import(`../../${host}/hooks/scripts/lib/render.js`);
    const content = "The gateway cache lasts thirty minutes and should be invalidated whenever the account changes its active project.";
    const personal = { ...memory, content };
    const normal = { type: "item", id: "i", project_id: "P", item: { kind: "fact", value: content } };
    assert.equal(render([personal], null, { collab: [normal] }).counts.team, 0);
    const reviewed = { ...normal, item: { ...normal.item, tags: { needs_review: true } } };
    const output = render([personal], null, { collab: [reviewed, reviewed] });
    assert.match(output.block, /Needs review/);
    assert.equal(output.counts.team, 1);
  });

  test(`${host}: known task and leaves deliver changed review snapshots once`, async () => {
    const { renderAgentMemory } = await import(`../../${host}/hooks/scripts/lib/agent-memory.js`);
    const { mergeLedger } = await import(`../../${host}/hooks/scripts/lib/state-data.js`);
    const task = { id: "task", type: "agent_node", content: "Gateway cache", version: 1, why: { route: "task/new" } };
    const state = { ...memory, type: "state", why: { route: "state" } };
    const first = renderAgentMemory([task, state]);
    let ledger = mergeLedger(null, first.emitted).ledger;
    const known = { ...task, why: { route: "task" } };
    assert.equal(renderAgentMemory([known, state], { ledger }), null);
    for (const reviews of [[review("correct")], [review("purge")], [], [review("correct")]]) {
      const next = renderAgentMemory([{ ...known, reviews }, { ...state, reviews }], { ledger });
      assert.ok(next);
      assert.equal(next.emitted.tasks.length, 1);
      assert.equal(next.emitted.states.length, 1);
      if (reviews.length) assert.match(next.text, /Needs review/);
      else assert.doesNotMatch(next.text, /Needs review/);
      ledger = mergeLedger(ledger, next.emitted).ledger;
      assert.equal(renderAgentMemory([{ ...known, reviews }, { ...state, reviews }], { ledger }), null);
    }
    const headerOnly = renderAgentMemory([{ ...known, reviews: [review("purge")] }, { ...state, reviews: [review("correct")] }], { ledger });
    assert.ok(headerOnly);
    assert.equal(headerOnly.emitted.tasks.length, 1);
    assert.deepEqual(headerOnly.emitted.states, []);
  });
}
