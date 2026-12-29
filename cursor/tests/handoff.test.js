import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "../../codex/tests/helpers/personal.js";
import { handoffPrompt, sessionNotice } from "../hooks/scripts/lib/notice.js";
import { engineSessionIdFor } from "../hooks/scripts/lib/state.js";
import { routeHandoff, guardHandoff } from "../hooks/scripts/lib/new-chat.js";

async function fixture(t) {
  const s = await setup(t, {pendingHandoffs:["t1"]});
  const item = { task_id: "t1", summary: "private", sender: "Bob", is_new: true };
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/navigation")
    ? Response.json({ data: { handoffs: [item] } })
    : s.engine.fetchImpl(url, init);
  const chat = id => ({ session_id: id, conversation_id: id, cwd: s.input.cwd, explicit_cwd: s.input.cwd });
  const source = chat("s1");
  const dest = chat("s2");
  await sessionNotice(source, s.ctx);
  const submit = (prompt, input = source) => routeHandoff({ ...input, prompt }, s.config);
  return { ...s, item, source, dest, submit };
}

test("Cursor blocks the source and gives only a reviewed local prefill and manual first message", async t => {
  const { submit, item, source, config } = await fixture(t);
  for (const prompt of ["接手", "不要新对话接手", "新对话接受？", "就在这里接手"]) {
    assert.equal(await submit(prompt), null);
  }
  const prompt = handoffPrompt({ project: "P", task: "t1" });
  const { stop } = await submit("新对话接受");
  assert.match(stop, /New Chat/);
  assert.ok(stop.includes(prompt));
  const url = new URL(stop.match(/cursor:\/\/\S+/)[0]);
  assert.equal(url.hostname, "anysphere.cursor-deeplink");
  assert.equal(url.pathname, "/prompt");
  assert.deepEqual([...url.searchParams], [["text", prompt]]);
  assert.doesNotMatch(stop, /private|Bob|s1|https:/);
  assert.ok((await submit(prompt)).stop);
  const claim = { id: "t1", action: "update", status: "in_progress" };
  assert.ok((await guardHandoff({ ...source, tool_input: claim }, config, "task")).deny);
  for (const input of [{ primary: false }, { conversation_id: undefined }, { workspace_roots: ["/a", "/b"] }]) {
    assert.doesNotMatch((await submit("新会话接手", { ...source, ...input })).stop, /cursor:\/\//);
  }
  item.task_id = "t2";
  assert.doesNotMatch((await submit("新对话接手")).stop, /cursor:\/\//);
});

test("Cursor checks a fresh conversation and revalidates its exact claim at tool time", async t => {
  const { submit, item, dest, config, ctx } = await fixture(t);
  const prompt = handoffPrompt({ project: "P", task: "t1" });
  await submit("新会话接手 task:t1");
  await sessionNotice(dest, ctx);
  assert.ok((await submit(handoffPrompt({ project: "other", task: "t1" }), dest)).stop);
  assert.equal(await submit(prompt, dest), null);
  assert.ok((await submit(prompt, dest)).stop);
  const args = { project_id: "P", session: engineSessionIdFor(config.dataDir, dest.session_id),
    id: "t1", action: "update", status: "in_progress" };
  const guard = patch => guardHandoff({ ...dest, tool_input: { ...args, ...patch } }, config, "task");
  assert.equal(await guard({}), null);
  for (const patch of [{ force: true }, { id: "other" }, { session: "s1" }, { project_id: "Q" }]) {
    assert.ok((await guard(patch)).deny);
  }
  for (const key of ["holder_session_id", "assignee_subject_id", "status"]) {
    item[key] = "other";
    assert.ok((await guard({})).deny);
    delete item[key];
  }
});
