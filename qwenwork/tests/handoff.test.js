import assert from "node:assert/strict";
import test from "node:test";
import { setup } from "../../codex/tests/helpers/personal.js";
import { sessionNotice, handoffPrompt } from "../hooks/scripts/lib/notice.js";
import { openHandoff } from "../hooks/scripts/lib/new-chat.js";
import { mcpClient } from "../hooks/scripts/lib/mcp-client.js";

async function pending(t, ids) {
  const s = await setup(t, {pendingHandoffs:ids});
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/navigation")
    ? Response.json({data:{handoffs:ids.map(task_id => ({task_id, summary:"private text"}))}})
    : s.engine.fetchImpl(url, init);
  return s;
}

const first = handoffPrompt({project:"P", task:"t1"});
const claim = {action:"update", status:"in_progress", id:"t1", session:"s2", project_id:"P"};

test("QwenWork offers only a verified first message, rejects source claims and rechecks new task writes", async t => {
  const pendingHandoffs = ["t1"];
  const {ctx, config, input, engine} = await pending(t, pendingHandoffs);
  const source = {...input, prompt_id:"old"};
  await sessionNotice(source, ctx);
  for (const prompt of ["接手", "不要新会话接手", "解释新对话接手", "就在这里接手"]) {
    assert.equal(await openHandoff({...source, prompt}, config), null);
  }
  for (const prompt of ["新对话接手", "新会话接手", "新对话接受"]) {
    const result = await openHandoff({...source, prompt}, config);
    assert.match(result.stop, /⌘N/);
    assert.equal(result.stop.split("\n").at(-1), first);
  }
  assert.ok((await mcpClient.guardHandoff(source, config, "task", {...claim, session:"s1"})).deny);
  assert.ok((await openHandoff({...source, prompt:first}, config)).stop);
  const next = {...input, session_id:"s2", prompt_id:"new", prompt:first};
  await sessionNotice(next, ctx);
  assert.equal(await openHandoff(next, config), null);
  for (const change of [{force:true}, {project_id:"Q"}, {session:"s1"}, {id:"t2"}]) {
    assert.ok((await mcpClient.guardHandoff(next, config, "task", {...claim, ...change})).deny);
  }
  assert.equal(await mcpClient.guardHandoff(next, config, "task", claim), null);
  pendingHandoffs.pop();
  assert.ok((await mcpClient.guardHandoff(next, config, "task", claim)).deny);
  assert.ok(!engine.requests.some(r => r.method !== "GET" && r.path.includes("/collab/tasks")));
});

test("QwenWork withholds a first message for ambiguity, stale choices and account changes", async t => {
  const {ctx, config, input, patch} = await pending(t, ["t1","t2"]);
  await sessionNotice(input, ctx);
  const submit = prompt => openHandoff({...input, prompt_id:"src", prompt}, config);
  assert.doesNotMatch((await submit("新会话接手")).stop, /⌘N/);
  assert.doesNotMatch((await submit("新会话接手 task:t3")).stop, /⌘N/);
  assert.ok((await submit("新会话接手 task:t1")).stop.endsWith(first));
  patch({handoffReceipt:{subject:"bob", project:"P", ids:["t1"]}});
  assert.doesNotMatch((await submit("新会话接手 task:t1")).stop, /⌘N/);
});

test("QwenWork protects a whole turn without prompt_id and only accepts a first turn", async t => {
  const {input, ctx, config, patch} = await pending(t, ["t1"]);
  await sessionNotice(input, ctx);
  const send = prompt => openHandoff({...input, prompt}, config);
  await send("新对话接手");
  assert.ok((await mcpClient.guardHandoff(input, config, "task", {...claim, session:"s1"})).deny);
  assert.equal(await send("就在这里接手"), null);
  assert.equal(await mcpClient.guardHandoff(input, config, "task", {...claim, session:"s1"}), null);
  patch({hasEngineTurns:true});
  assert.ok((await send(first)).stop);
});

test("QwenWork blocks a wrapped source task call with the documented PreToolUse exit", async t => {
  const {spawnSync} = await import("node:child_process");
  const {fileURLToPath} = await import("node:url");
  const {input, ctx, config} = await pending(t, ["t1"]);
  await sessionNotice(input, ctx);
  await openHandoff({...input, prompt:"新对话接手"}, config);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../hooks/scripts/tool-guard.js", import.meta.url))], {
    env:{HOME:input.cwd, PATH:process.env.PATH, PLUGIN_DATA:config.dataDir, EVEROS_URL:config.url, EVEROS_KEY:config.key},
    input:JSON.stringify({...input, tool_name:"qw-builtin_qwenwork_mcp_tool_call",
      tool_input:{toolName:"mcp__everos__task", arguments:{...claim, session:"s1"}}}),
    encoding:"utf8", timeout:5000,
  });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /只能在新任务/);
});
