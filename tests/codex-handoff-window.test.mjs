import test from "node:test";
import assert from "node:assert/strict";
import { handoffSelection } from "../codex/hooks/scripts/lib/notice.js";
import { parseHandoffRequest as parseWindowRequest } from "../codex/hooks/scripts/lib/notice.js";

test("only an explicit standalone new-chat request can launch Codex", () => {
  for (const input of ["新对话接手", "新会话接手", "新开会话接手。"]) {
    assert.deepEqual(parseWindowRequest(input), { id: null });
  }
  assert.deepEqual(parseWindowRequest("新会话接手 task:t-2"), { id: "t-2" });
  for (const input of ["接手", "就在这里接手", "不要新对话接手", "新会话接手？", "新对话接手 task:x;pwd", "新对话接手\n别的"]) {
    assert.equal(parseWindowRequest(input), null);
  }
});

test("pending handoff selection must match the original identity, project and task", () => {
  const original = { subject: "alice", project: "P", ids: ["t1"] };
  assert.equal(handoffSelection(original, original, null), "t1");
  for (const diff of [{project:"Q"}, {subject:"bob"}, {ids:[]}, {ids:["t2"]}, {ids:["t1","t2"]}]) {
    assert.equal(handoffSelection(original, {...original, ...diff}, null), null);
  }
  const many = {...original, ids:["t1","t2"]};
  assert.equal(handoffSelection(many, many, null), null);
  assert.equal(handoffSelection(many, many, "t2"), "t2");
  assert.equal(handoffSelection(many, many, "t3"), null);
  assert.equal(handoffSelection(many, original, null), null);
  assert.equal(handoffSelection(null, original, null), null);
});

test("window routing rechecks pending assignments and refuses a paused conversation", async t => {
  const {setup} = await import("../codex/tests/helpers/personal.js");
  const {sessionNotice, verifiedHandoff} = await import("../codex/hooks/scripts/lib/notice.js");
  const s = await setup(t, {pendingHandoffs:["t1"]});
  let ids = ["t1"];
  let calls = 0;
  s.config.fetchImpl = (url, init) => {
    if (!new URL(url).pathname.endsWith("/navigation")) return s.engine.fetchImpl(url, init);
    calls++;
    return Response.json({data:{handoffs:ids.map(task_id => ({task_id, is_new:false}))}});
  };
  const {handoffSnapshot} = await sessionNotice(s.input, {...s.ctx, startupDisplay:true});
  assert.deepEqual(handoffSnapshot, {subject:"alice", project:"P", ids:["t1"]});
  const verify = () => verifiedHandoff(s.input, s.config, handoffSnapshot, null);
  assert.deepEqual(await verify(), {project:"P",task:"t1"});
  ids = ["other"];
  assert.equal(await verify(), null);
  ids = ["t1"];
  const previous = calls;
  s.patch({upload:false});
  assert.equal(await verify(), null);
  assert.equal(calls, previous);
});

test("explicit acceptance aliases only, including 接受", () => {
  for (const text of ["新对话接受", "新会话接受", "新开一个对话接手", "在新对话里接手", "新对话接手。"]) {
    assert.deepEqual(parseWindowRequest(text), {id:null});
  }
  for (const text of ["接手", "新对话接受吗", "不要在新对话里接手", "新对话接手task:x && echo", "新对话接受？"]) {
    assert.equal(parseWindowRequest(text), null);
  }
});

test("Codex native routing verifies assignment, queues exactly once and keeps the source free", async t => {
  const {setup} = await import("../codex/tests/helpers/personal.js");
  const {sessionNotice} = await import("../codex/hooks/scripts/lib/notice.js");
  const {openHandoff} = await import("../codex/hooks/scripts/lib/handoff-window.js");
  const s = await setup(t, {pendingHandoffs:["t1"]});
  let ids = ["t1"];
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/navigation")
    ? Response.json({data:{handoffs:ids.map(task_id => ({task_id, summary:"untrusted text"}))}})
    : s.engine.fetchImpl(url, init);
  const {handoffSnapshot} = await sessionNotice(s.input, {...s.ctx, startupDisplay:true});
  const events = [];
  const tid = "01234567-89ab-7def-9192-123456789abc";
  const actions = {
    create: async cwd => {assert.equal(cwd, s.input.cwd);events.push("create");return tid;},
    queue: async (cwd, id, prompt) => {
      assert.equal(id,tid);
      assert.match(prompt, /项目 P .*task:t1/);
      assert.doesNotMatch(prompt, /untrusted text|s1/);
      events.push("queue");
    },
    show: async id => {assert.equal(id,tid);events.push("show");return true;}
  };
  const submit = (prompt, surface, ops=actions) => openHandoff({...s.input,prompt}, s.config, ()=>{}, surface, ops);
  assert.equal(await submit("接手","cli"), null);
  const desktop = await submit("新对话接受","desktop");
  assert.match(desktop.additionalContext, /create_thread/);
  assert.match(desktop.additionalContext, /navigate_to_codex_page/);
  assert.doesNotMatch(desktop.additionalContext, /untrusted text/);
  assert.deepEqual(events, []);
  ids = ["t2"];
  assert.ok((await submit("新会话接手","cli")).stop);
  assert.deepEqual(events, []);
  ids = ["t1"];
  const result = await submit("新会话接手","cli");
  assert.match(result.stop, /已发送/);
  await submit("新对话接受","cli");
  assert.equal(events.filter(x=>x==="create").length, 1);
  assert.equal(events.filter(x=>x==="queue").length, 1);
  assert.deepEqual(events.slice(0,3), ["create","queue","show"]);
});

test("Codex retries only a confirmed missing rollout, never an uncertain submission", async () => {
  const {queueThread} = await import("../codex/hooks/scripts/lib/handoff-window.js");
  const id = "01234567-89ab-7def-9192-123456789abc";
  let attempts = 0;
  assert.equal(await queueThread("/test", id, "prompt", async () => {
    if (++attempts === 1) throw {stderr:"thread/queue/add failed: failed to read thread: invalid thread-store request: no rollout found for thread id " + id};
    return {stderr:""};
  }), true);
  assert.equal(attempts, 2);
  await assert.rejects(queueThread("/test", id, "prompt", async () => { attempts++; throw Error("timeout"); }));
  assert.equal(attempts, 3);
});

test("A new Codex conversation must match its own pending receipt", async t => {
  const {setup} = await import("../codex/tests/helpers/personal.js");
  const {sessionNotice, handoffPrompt} = await import("../codex/hooks/scripts/lib/notice.js");
  const {openHandoff} = await import("../codex/hooks/scripts/lib/handoff-window.js");
  const s = await setup(t, {pendingHandoffs:["t1"]});
  let extra = {};
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/navigation")
    ? Response.json({data:{handoffs:[{task_id:"t1", ...extra}]}})
    : s.engine.fetchImpl(url, init);
  const check = () => openHandoff({...s.input,prompt:handoffPrompt({project:"P", task:"t1"})}, s.config, ()=>{}, "desktop");
  assert.ok((await check()).stop);
  await sessionNotice(s.input, {...s.ctx, startupDisplay:true});
  assert.equal(await check(), null);
  for (extra of [{holder:{session:"other"}},{status:"done"},{assignee_subject_id:"bob"}]) assert.ok((await check()).stop);
});

test("Codex protects handoff task writes for the requesting and receiving turn only", async t => {
  const {setup} = await import("../codex/tests/helpers/personal.js");
  const {sessionNotice, handoffPrompt} = await import("../codex/hooks/scripts/lib/notice.js");
  const {mcpClient} = await import("../codex/hooks/scripts/lib/mcp-client.js");
  const s = await setup(t, {pendingHandoffs:["t1"]});
  let pending = true;
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/navigation")
    ? Response.json({data:{handoffs: pending ? [{task_id:"t1"}] : []}})
    : s.engine.fetchImpl(url, init);
  await sessionNotice(s.input, {...s.ctx, startupDisplay:true});
  s.patch({prompts:{src:"新对话接受", dest:handoffPrompt({project:"P",task:"t1"})}});
  const check = (turn_id, patch) => mcpClient.guardHandoff({...s.input,turn_id}, s.config, "task", {
    action:"update", project_id:"P", id:"t1", status:"in_progress", session:"s1", ...patch,
  });
  assert.ok((await check("src")).deny);
  assert.equal(await check("other"), null);
  assert.equal(await check("dest"), null);
  for (const patch of [{id:"t2"},{session:"s2"},{force:true},{project_id:"Q"}]) assert.ok((await check("dest",patch)).deny);
  pending = false;
  assert.ok((await check("dest")).deny);
});

test("A stale pending list cannot override the actual task holder, assignment or status", async t => {
  const {setup} = await import("../codex/tests/helpers/personal.js");
  const {sessionNotice, verifiedHandoff} = await import("../codex/hooks/scripts/lib/notice.js");
  const s = await setup(t, {pendingHandoffs:["t1"]});
  let change = {};
  s.config.fetchImpl = (url,init) => {
    const route = new URL(url).pathname;
    if (route.endsWith("/navigation")) return Response.json({data:{handoffs:[{task_id:"t1"}]}});
    if (route.endsWith("/collab/tasks/t1")) return Response.json({data:{
      id:"t1", project_id:"P", status:"pending_handoff", holder:null, handoff:{to_subject_id:"alice"}, ...change,
    }});
    return s.engine.fetchImpl(url,init);
  };
  const {handoffSnapshot} = await sessionNotice(s.input, s.ctx);
  const verify = () => verifiedHandoff(s.input,s.config,handoffSnapshot);
  assert.ok(await verify());
  for (change of [{id:"t2"},{project_id:"Q"},{holder:{session:"other"}},{status:"done"},{handoff:null},{handoff:{to_subject_id:"bob"}}]) {
    assert.equal(await verify(), null);
  }
});
