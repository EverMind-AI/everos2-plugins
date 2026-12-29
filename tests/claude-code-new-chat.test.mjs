import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "../codex/tests/helpers/personal.js";
import { sessionNotice, handoffPrompt } from "../claude-code/hooks/scripts/lib/notice.js";
import { openHandoff, openTerminal, guardHandoff } from "../claude-code/hooks/scripts/lib/new-chat.js";

async function pending(t) {
  const s = await setup(t, {pendingHandoffs:["t1"]});
  s.input.prompt_id = "turn-1";
  s.tasks = [{task_id:"t1",summary:"secret text",status:"pending_handoff",assignee_subject_id:"alice"}];
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/navigation")
    ? Response.json({data:{handoffs:s.tasks}}) : s.engine.fetchImpl(url, init);
  await sessionNotice(s.input, {...s.ctx,startupDisplay:true});
  return s;
}

test("Claude Code stops the original turn and opens a clean session only once", async t => {
  const s = await pending(t);
  const launches = [];
  const send = prompt => openHandoff({...s.input,prompt}, s.config, (...args) => launches.push(args));
  for (const prompt of ["接手","就在这里接手","不要新对话接手","新对话接手？"]) assert.equal(await send(prompt),null);
  assert.ok((await send("新对话接手 task:other")).stop);
  assert.deepEqual(launches,[]);
  assert.match((await send("新对话接受")).stop,/Terminal/);
  assert.match((await send("新会话接手")).stop,/重复/);
  assert.deepEqual(launches,[[s.input.cwd,handoffPrompt({project:"P",task:"t1"})]]);
  const claim = {project_id:"P",session:"s1",id:"t1",action:"update",status:"in_progress"};
  assert.ok((await guardHandoff(s.input,s.config,"task",claim)).deny);
  assert.ok((await send(launches[0][1])).stop);
});

test("Claude Code verifies the current task on prompt and again before its claim", async t => {
  const s = await pending(t);
  const input = {...s.input, prompt:handoffPrompt({project:"P",task:"t1"})};
  const claim = {project_id:"P",session:"s1",id:"t1",action:"update",status:"in_progress"};
  const check = (args, tool="task") => guardHandoff(s.input,s.config,tool,{...claim,...args});
  assert.ok((await openHandoff({...input,prompt_id:null},s.config)).stop);
  assert.equal(await openHandoff(input,s.config),null);
  assert.equal(s.state().handoffReceipt.launch.prompt, "turn-1");
  assert.equal(await check({}),null);
  for (const args of [{project_id:"Q"},{id:"t2"},{session:"other"},{force:true},{action:"create"},{status:"done"}]) {
    assert.ok((await check(args)).deny);
  }
  assert.ok((await check({},"task_handoff")).deny);
  for (const extra of [{holder:"other"},{assignee_subject_id:"bob"},{status:"done"}]) {
    s.tasks = [{task_id:"t1", ...extra}];
    assert.ok((await check({})).deny);
    assert.ok((await openHandoff(input,s.config)).stop);
  }
  assert.equal(await guardHandoff({...input,prompt_id:"later"},s.config,"task",{}),null);
  s.config.isCurrent = () => false;
  assert.ok((await check({})).deny);
});

test("Claude Code manual fallback shows a command only for a verified assignment", async t => {
  const s = await pending(t);
  const send = (extra={}) => openHandoff({...s.input,prompt:"新会话接手",...extra},s.config,() => false);
  for (const extra of [{cwd:"relative"},{session_id:"unknown"},{agent_id:"child"},{attachments:[{}]}]) {
    assert.doesNotMatch((await send(extra)).stop,/claude '/);
  }
  s.tasks.push({task_id:"t2"});
  assert.doesNotMatch((await send()).stop,/claude '/);
  const {stop} = await send({prompt:"新会话接手 task:t1"});
  assert.ok(stop.endsWith("claude '" + handoffPrompt({project:"P",task:"t1"}) + "'"));
  assert.doesNotMatch(stop,/secret text/);
  assert.match((await send({prompt:'<pasted_content id="a">\n新对话接受 task:t1\n</pasted_content id="a">'})).stop,/claude '/);
});

test("Claude Code launcher passes exactly one quoted argument with a fresh working directory", {skip:process.platform==="win32"}, async t => {
  const {execFileSync} = await import("node:child_process");
  const fs = await import("node:fs");
  const s = await pending(t);
  const cwd = s.input.cwd + "/project ' $(echo ignored)";
  fs.mkdirSync(cwd);
  const binary = cwd + "/claude";
  fs.writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$#" "$1"\n', {mode:0o700});
  const prompt = handoffPrompt({project:"P",task:"t1"});
  let result, file;
  assert.equal(await openTerminal(cwd,prompt,binary,async (cmd,argv) => {
    assert.equal(cmd,"/usr/bin/open");
    assert.deepEqual(argv.slice(0,2),["-a","Terminal"]);
    file = argv[2];
    result = execFileSync(file,[],{encoding:"utf8"});
  }), true);
  assert.equal(result, cwd + "\n1\n" + prompt + "\n");
  assert.equal(fs.existsSync(file),false);
  assert.equal(await openTerminal(cwd,prompt,binary,async (_,argv) => {
    file = argv[2];
    throw new Error("cancelled");
  }),false);
  assert.equal(fs.existsSync(file),false);
});

test("unverified Claude Code requests stop at the installed UserPromptSubmit hook",async () => {
  const {sandbox, runHookScript} = await import("../claude-code/tests/helpers/run-hook.js");
  const box = sandbox({client:null});
  const result = await runHookScript("hooks/scripts/recall.js",{
    hook_event_name:"UserPromptSubmit",session_id:"source",prompt_id:"turn-1",cwd:box.home,prompt:"新对话接手",
  },box.env);
  assert.equal(result.stderr,"");
  assert.equal(result.json.continue,false);
  assert.match(result.json.stopReason,/未领取/);
});

test("the installed Claude Code PreToolUse hook enforces the destination turn", async () => {
  const {sandbox,runHookScript} = await import("../claude-code/tests/helpers/run-hook.js");
  const {loadConfig} = await import("../claude-code/hooks/scripts/lib/config.js");
  const {updateState,connectionKey} = await import("../claude-code/hooks/scripts/lib/state.js");
  const {KEY} = await import("../claude-code/tests/helpers/fake-engine.js");
  const box = sandbox({url:"http://127.0.0.1:1",key:KEY});
  const config = loadConfig(box.env,{readOnly:true});
  updateState(config.dataDir,"target",{
    connKey:connectionKey(config),project:{id:"P"},handoffReceipt:{
      subject:"alice",project:"P",ids:["t1"],launch:{prompt:"turn-1",task:"t1",at:Date.now()},
    },
  });
  const result = await runHookScript("hooks/scripts/tool-guard.js",{
    hook_event_name:"PreToolUse",session_id:"target",prompt_id:"turn-1",cwd:box.home,
    tool_name:"mcp__plugin_everos_everos__task",
    tool_input:{id:"t1",project_id:"P",session:"target",action:"update",status:"in_progress",force:true},
  },box.env);
  assert.equal(result.stderr,"");
  assert.equal(result.json.hookSpecificOutput.permissionDecision,"deny");
  assert.match(result.json.hookSpecificOutput.permissionDecisionReason,/仅允许本会话/);
});
