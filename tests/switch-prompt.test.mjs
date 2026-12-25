import assert from "node:assert/strict";
import test from "node:test";
import { switchPrompts } from "../codex/hooks/scripts/lib/switch-prompt.js";

const choice = { question: "First service or second?", label: "This assistant only" };
function begin(capabilities) {
  const sent = [];
  const prompts = switchPrompts(request => sent.push(request));
  prompts.receive({ method: "initialize", params: { capabilities } });
  return { prompts, sent };
}

test("use the browser when clients do not support form requests", () => {
  for (const capability of [undefined, false, { url: {} }, { form: false }]) {
    const { prompts, sent } = begin({ elicitation: capability });
    assert.equal(prompts.ask(5, choice), "browser");
    assert.deepEqual(sent, []);
  }
});

test("host confirmation applies only to the matching request, one time", async () => {
  const { prompts, sent } = begin({ elicitation: { form: {} } });
  const answer = prompts.ask(9, choice);
  try {
    const [{ id, method, params }] = sent;
    assert.equal(method, "elicitation/create");
    assert.deepEqual(params.requestedSchema.required, ["onlyHere"]);
    assert.deepEqual(Object.keys(params.requestedSchema.properties), ["onlyHere"]);
    const result = { action: "accept", content: { onlyHere: true } };
    assert.equal(prompts.receive({ id, method: "tools/call", result }), false);
    assert.equal(prompts.receive({ jsonrpc: "2.0", id: id + "x", result }), true);
    assert.equal(prompts.ask(10, choice), "busy");
    assert.equal(prompts.receive({ jsonrpc: "2.0", id, result }), true);
    assert.equal(await answer, "here");
    assert.equal(prompts.receive({ jsonrpc: "2.0", id, result }), true);
    const second = prompts.ask(11, choice);
    assert.notEqual(sent[1].id, id);
    prompts.receive({ jsonrpc: "2.0", id, result });
    prompts.close();
    assert.equal(await second, "unanswered");
  } finally { prompts.close(); }
});

test("only an explicit refusal counts as a user decision", async () => {
  for (const result of [{ action: "decline" }, { action: "accept", content: { onlyHere: false } }]) {
    const { prompts, sent } = begin({ elicitation: {} });
    const answer = prompts.ask(3, choice);
    prompts.receive({ jsonrpc: "2.0", id: sent[0].id, result });
    assert.equal(await answer, "cancel");
  }
});

test("dismissal, malformed replies and host cancellation are not user decisions", async () => {
  for (const reply of [
    { result: { action: "cancel" } },
    { result: { action: "accept" } },
    { result: { action: "accept", content: { onlyHere: "true" } } },
    { result: { action: "accept", content: { onlyHere: true, global: true } } },
    { result: { action: "accept", content: { onlyHere: true } }, error: { code: -32601 } },
    { error: { code: -32602 } },
  ]) {
    const { prompts, sent } = begin({ elicitation: {} });
    const answer = prompts.ask(3, choice);
    prompts.receive({ jsonrpc: "2.0", id: sent[0].id, ...reply });
    assert.equal(await answer, "unanswered");
  }
  const { prompts } = begin({ elicitation: {} });
  const answer = prompts.ask("a", choice);
  prompts.receive({ method: "notifications/cancelled", params: { requestId: "a" } });
  assert.equal(await answer, "unanswered");
});

test("timeout is distinct from refusal and a late answer cannot switch a later request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { prompts, sent } = begin({ elicitation: {} });
  const answer = prompts.ask(3, choice);
  t.mock.timers.tick(90000);
  assert.equal(await answer, "timed_out");
  const next = prompts.ask(4, choice);
  prompts.receive({ jsonrpc: "2.0", id: sent[0].id, result: { action: "accept", content: { onlyHere: true } } });
  prompts.receive({ jsonrpc: "2.0", id: sent[1].id, error: { code: -32601 } });
  assert.equal(await next, "browser");
});

test("a malformed choice never selects a row or opens a different prompt", async () => {
  const { prompts, sent } = begin({ elicitation: {} });
  const answer = prompts.ask(3, { ...choice, choices: ["one", "two"] });
  prompts.receive({ jsonrpc: "2.0", id: sent[0].id, result: { action: "accept", content: { selection: "three" } } });
  assert.equal(await answer, "unanswered");
});
