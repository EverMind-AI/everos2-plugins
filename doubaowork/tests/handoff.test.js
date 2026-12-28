import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "../../codex/tests/helpers/personal.js";
import { handoffPrompt } from "../hooks/scripts/lib/notice.js";
import { handleHandoff } from "../hooks/scripts/hook.mjs";

const prompt = handoffPrompt({project:"P", task:"t1"});
async function fixture(t) {
  const s = await setup(t, {pendingHandoffs:["t1"]});
  const calls = [];
  const pending = [{task_id:"t1", summary:"secret progress", sender:"untrusted"}];
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/navigation")
    ? Response.json({data:{handoffs:pending}}) : s.engine.fetchImpl(url, init);
  const run = async (...args) => { calls.push(args); };
  const send = (text, extra = {}, opener = run) =>
    handleHandoff({...s.input, text, primary:true, ...extra}, s.ctx, opener);
  return {...s, calls, pending, send};
}

test("Doubao blocks the source and requests one native new draft, with no automatic send", async t => {
  const s = await fixture(t);
  for (const text of ["接手", "不要新对话接手", "就在这里接手", "新对话接手？", "新会话接手 task:a&b"]) {
    assert.equal(await s.send(text), null);
  }
  assert.equal(s.engine.requests.length, 0);
  assert.ok((await s.send("新对话接受", {primary:false})).stop);
  assert.equal(s.calls.length, 0);
  const {stop} = await s.send("新对话接受");
  assert.match(stop, /预填/);
  assert.ok(stop.includes(prompt));
  assert.doesNotMatch(stop, /untrusted|secret progress/);
  const [bin, args] = s.calls[0];
  assert.equal(bin, "/usr/bin/open");
  assert.deepEqual(args, ["doubaowork://flow/chat/chat_page?open_new_conversation=1&input_text=" + encodeURIComponent(prompt)]);
  assert.ok((await s.send("新会话接手")).stop);
  assert.ok((await s.send(prompt)).stop);
  assert.equal(s.calls.length, 1);
  assert.equal(await s.send(prompt, {session_id:"fresh"}), null);
  assert.ok(!s.engine.requests.some(r => r.method !== "GET" && /tasks|handoff|memories\/add/.test(r.path)));
});

test("Doubao rechecks pending recipients and refuses mismatched destinations and paused sessions", async t => {
  const s = await fixture(t);
  for (const extra of [{holder:{session:"other"}}, {status:"done"}, {assignee_subject_id:"bob"}]) {
    s.pending[0] = {task_id:"t1", ...extra};
    assert.ok((await s.send(prompt)).stop);
    assert.ok((await s.send("新对话接手")).stop);
  }
  s.pending[0] = {task_id:"t1"};
  assert.ok((await s.send(handoffPrompt({project:"Q", task:"t1"}))).stop);
  s.patch({upload:false});
  assert.ok((await s.send("新对话接手")).stop);
  assert.equal(s.calls.length, 0);
});

test("Doubao requires an explicit choice among several tasks and provides manual fallback", async t => {
  const s = await fixture(t);
  s.pending.push({task_id:"t2"});
  assert.ok((await s.send("新对话接手")).stop);
  assert.ok((await s.send("新对话接手 task:other")).stop);
  assert.equal(s.calls.length, 0);
  const result = await s.send("新对话接手 task:t1", {}, async () => {throw Error("private path");});
  assert.match(result.stop, /手动/);
  assert.ok(result.stop.includes(prompt));
  assert.doesNotMatch(result.stop, /private path|t2/);
});

test("a source without prior turns cannot consume the draft after a receipt refresh", async t => {
  const s = await fixture(t);
  assert.ok((await s.send("新会话接手")).stop);
  assert.equal(s.calls.length, 1);
  s.pending.length = 0;
  assert.ok((await s.send("新会话接手")).stop);
  s.pending.push({task_id:"t1"});
  assert.ok((await s.send(prompt))?.stop);
  assert.equal(s.calls.length, 1);
});
