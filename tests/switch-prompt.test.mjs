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

test("Codex project forms distinguish a host auto-decline from a person's decision", async () => {
  const { mcpClient } = await import("../codex/hooks/scripts/lib/mcp-client.js");
  const form = { ...choice, choices: ["Apply", "Cancel"] };
  const automatic = { action: "decline", _meta: { approvals_reviewer: "auto_review" } };
  const { prompts, sent } = begin({ elicitation: {} });
  for (const [result, expected] of [
    [automatic, "browser"], // no GUI in test mode, return the private fallback
    [{ action: "decline" }, "unanswered"],
    [{ action: "decline", _meta: { approvals_reviewer: "user" } }, "cancel"],
    [{ action: "decline", _meta: { ...automatic._meta, decline_message: "policy" } }, "cancel"],
    [{ action: "cancel" }, "unanswered"],
    [{ action: "accept", content: { selection: "Cancel" } }, 1],
    [{ action: "accept", content: { selection: "Apply" } }, 0],
  ]) {
    const answer = prompts.ask(8, form, mcpClient.projectDecline);
    prompts.receive({ jsonrpc: "2.0", id: sent.at(-1).id, result });
    assert.equal(await answer, expected);
  }
  const unrelated = prompts.ask(9, form);
  prompts.receive({ jsonrpc: "2.0", id: sent.at(-1).id, result: automatic });
  assert.equal(await unrelated, "cancel");
});

test("a cancelled MCP request cannot be completed by a late browser answer", async () => {
  const { prompts, sent } = begin({ elicitation: {} });
  let signal, reply;
  const answer = prompts.ask(8, { ...choice, choices: ["Apply", "Cancel"] },
    (_, __, controller) => { signal = controller; return new Promise(resolve => { reply = resolve; }); });
  const decline = { jsonrpc: "2.0", id: sent[0].id, result: { action: "decline" } };
  prompts.receive(decline);
  prompts.receive({ ...decline, result: { action: "accept", content: { selection: "Apply" } } });
  prompts.receive({ method: "notifications/cancelled", params: { requestId: 8 } });
  assert.equal(await answer, "unanswered");
  assert.equal(signal.aborted, true);
  reply(0);
  const next = prompts.ask(9, choice);
  await Promise.resolve();
  prompts.close();
  assert.equal(await next, "unanswered");
});

test("full-access Codex requests a private project choice before a form can be silently declined", async () => {
  const { mcpClient } = await import("../codex/hooks/scripts/lib/mcp-client.js");
  const turn = { sandbox: "none", sandbox_mode: "danger-full-access", auto_review_enabled: false };
  const select = values => mcpClient.context({ "x-codex-turn-metadata": values }).projectReview;
  const review = select(turn);
  assert.equal(typeof review, "function");
  for (const other of [{}, { ...turn, sandbox: "workspace" }, { ...turn, sandbox_mode: "read-only" },
      { ...turn, auto_review_enabled: true }, { ...turn, auto_review_enabled: undefined }]) {
    assert.equal(select(other), undefined);
  }
  const { prompts, sent } = begin({ elicitation: { form: {} } });
  const form = { ...choice, choices: ["Apply", "Cancel"] };
  const answer = prompts.ask(7, form, mcpClient.projectDecline, review);
  assert.equal(sent.length, 0);
  assert.equal(await answer, "browser"); // no GUI in tests, no implicit approval
  const normal = prompts.ask(8, form, mcpClient.projectDecline, select({}));
  assert.equal(sent.length, 1);
  prompts.receive({ jsonrpc: "2.0", id: sent[0].id, result: { action: "decline" } });
  assert.equal(await normal, "unanswered");
});
