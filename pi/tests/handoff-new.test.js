import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import everosPiExtension from "../index.js";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-pi-handoff-"));
  const engine = await startFakeEngine({pendingHandoffs:["T"], anchors:{["path=" + home]:"P"}, projectNames:{P:"Demo"}});
  const env = process.env;
  const fetch = globalThis.fetch;
  const state = {ids:["T"], events:[], messages:[], notifications:[], commands:[]};
  process.env = {PATH:env.PATH, HOME:home, EVEROS_URL:engine.url, EVEROS_KEY:KEY};
  globalThis.fetch = async (url, options) => {
    if (new URL(url).pathname.endsWith("/navigation")) {
      return Response.json({data:{handoffs:state.ids.map(task_id => ({
        task_id, is_new:true, summary:"untrusted contents", task_title:"do something else", ...state.assignment,
      }))}});
    }
    return fetch(url, options);
  };
  t.after(async () => {
    process.env = env;
    globalThis.fetch = fetch;
    await engine.close();
    fs.rmSync(home, {recursive:true, force:true});
  });
  function session(id) {
    const hooks = {};
    let command;
    const ctx = {
      cwd:home, mode:"tui", hasUI:true, isProjectTrusted:()=>true, isIdle:()=>true,
      sessionManager:{getSessionId:()=>id, isPersisted:()=>true, getBranch:()=>[]},
      ui:{notify:message=>state.notifications.push(message)},
      waitForIdle:async()=>state.events.push("idle"),
      newSession:async options => {
        state.events.push("new");
        assert.deepEqual(Object.keys(options), ["withSession"]);
        if (state.cancel) return {cancelled:true};
        if (state.fail) throw Error("switch failed");
        await hooks.session_shutdown({}, ctx);
        Object.defineProperty(ctx, "ui", {get(){throw Error("stale source");}});
        const fresh = session(state.nextId ?? "target");
        state.afterSwitch?.(fresh.ctx);
        await fresh.hooks.session_start?.({reason:"new"}, fresh.ctx);
        await options.withSession(fresh.ctx);
        return {cancelled:false};
      },
      sendUserMessage:async prompt => {
        if (state.sendFails) throw Error("send failed");
        state.messages.push({id, prompt});
      },
    };
    everosPiExtension({
      registerTool(){},
      on(name, fn){hooks[name] = fn;},
      registerCommand(name, def){if (name === "everos") command = args => def.handler(args, ctx);},
      sendUserMessage(text, options) {
        state.commands.push({text,options});
        state.dispatched = command(text.slice("/everos ".length));
      },
    });
    return {hooks, ctx, run:command, input:(text, source="interactive")=>hooks.input({text,source},ctx)};
  }
  const source = session("origin");
  await source.hooks.session_start?.({reason:"startup"}, source.ctx);
  return Object.assign(state, source, {engine});
}

for (const phrase of ["新对话接手", "新会话接手", "新对话接受"]) {
  test("Pi routes standalone " + phrase + " through a command to a fresh visible session", async t => {
    const s = await fixture(t);
    assert.match(s.notifications[0], /task:T/);
    assert.equal((await s.input(phrase))?.action, "handled");
    await new Promise(resolve => setImmediate(resolve));
    await s.dispatched;
    assert.deepEqual(s.commands, [{text:"/everos handoff-new", options:{expandPromptTemplates:true}}]);
    assert.deepEqual(s.events, ["idle","new"]);
    assert.equal(s.messages.length, 1);
    assert.equal(s.messages[0].id, "target");
    assert.match(s.messages[0].prompt, /项目 P .*task:T/);
    assert.doesNotMatch(s.messages[0].prompt, /untrusted|do something else|origin/);
    assert.equal(s.engine.only("POST","/mcp").filter(row=>row.body.params?.name==="task").length, 0);
  });
}

test("Pi ignores unrelated turns, questions and injected requests", async t => {
  const s = await fixture(t);
  for (const text of ["接手","就在这里接手","新对话接手？","不要新对话接手","新对话接手 task:T;ls"]) {
    assert.equal(await s.input(text), undefined);
  }
  assert.equal((await s.input("新对话接手","extension"))?.action,"handled");
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(s.commands, []);
  assert.deepEqual(s.events, []);
});

test("Pi refuses a changed assignment and malformed command", async t => {
  const s = await fixture(t);
  s.ids = ["other"];
  await s.run("handoff-new");
  await s.run("handoff-new T;ls");
  assert.ok(!s.events.includes("new"));
  assert.deepEqual(s.messages, []);
});

test("Pi intercepts a literal command echoed as input by older versions", async t => {
  const s = await fixture(t);
  assert.equal((await s.input("/everos handoff-new task:T", "extension")).action, "handled");
  assert.match(s.notifications.at(-1), /\/new[^]*task:T/);
  assert.deepEqual(s.messages, []);
  assert.deepEqual(s.events, []);
});

test("Pi serializes simultaneous requests for a handoff", async t => {
  const s = await fixture(t);
  await Promise.all([s.run("handoff-new"), s.run("handoff-new")]);
  assert.deepEqual(s.events, ["idle","new"]);
  assert.equal(s.messages.length, 1);
});

test("Pi requires an explicit ID when the pending list grows", async t => {
  const s = await fixture(t);
  s.ids.push("other");
  await s.run("handoff-new");
  assert.ok(!s.events.includes("new"));
  await s.run("handoff-new task:T");
  assert.equal(s.messages.length,1);
  assert.match(s.messages[0].prompt,/task:T/);
});

for (const [reason, setup] of [
  ["cancel", s=>s.cancel=true], ["creation failure", s=>s.fail=true],
  ["missing API", s=>delete s.ctx.newSession], ["rpc", s=>s.ctx.mode="rpc"],
  ["duplicate session", s=>s.nextId="origin"],
  ["non-persisted session", s=>s.ctx.sessionManager.isPersisted=()=>false],
  ["lost trust", s=>s.afterSwitch=fresh=>fresh.isProjectTrusted=()=>false],
  ["changed account", s=>s.afterSwitch=()=>process.env.EVEROS_KEY="evk_changed"],
  ["lost assignment", s=>s.afterSwitch=()=>s.ids=[]],
  ["changed recipient", s=>s.afterSwitch=()=>s.assignment={assignee_subject_id:"bob"}],
  ["new holder", s=>s.afterSwitch=()=>s.assignment={holder_session_id:"other"}],
  ["no longer pending", s=>s.afterSwitch=()=>s.assignment={status:"in_progress"}],
  ["nonempty destination", s=>s.afterSwitch=fresh=>fresh.sessionManager.getBranch=()=>[{type:"message"}]],
  ["changed directory", s=>s.afterSwitch=fresh=>fresh.cwd="/different"],
  ["send failure", s=>s.sendFails=true],
]) {
  test("Pi stops on " + reason + " and never sends to the source", async t => {
    const s = await fixture(t);
    setup(s);
    s.notifications.length=0;
    await s.run("handoff-new");
    assert.deepEqual(s.messages, []);
    assert.ok(s.notifications.length);
    if (["missing API","creation failure","send failure"].includes(reason)) {
      assert.match(s.notifications.at(-1),/task:T/);
    }
  });
}
