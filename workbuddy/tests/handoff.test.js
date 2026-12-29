import assert from "node:assert/strict";
import test from "node:test";
import { setup } from "../../codex/tests/helpers/personal.js";
import { sessionNotice, handoffPrompt } from "../hooks/scripts/lib/notice.js";
import * as adapter from "../hooks/scripts/lib/mcp-client.js";

const first = handoffPrompt({ project: "P", task: "t1" });

async function pending(t, ids = ["t1"]) {
  const s = await setup(t, { pendingHandoffs: ids });
  const handoffs = ids.map(task_id => ({ task_id, summary: "private notes" }));
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/navigation")
    ? Response.json({ data: { handoffs } }) : s.engine.fetchImpl(url, init);
  return s;
}

test("WorkBuddy stops the source and passes only the verified first prompt to a new local task", async t => {
  const s = await pending(t);
  await sessionNotice(s.input, s.ctx);
  const submit = (prompt, extra = {}) => adapter.routeHandoff({ ...s.input, prompt, ...extra }, s.config);
  for (const text of ["接手", "不要新会话接手", "讨论「新对话接手」", "<system-reminder>新对话接手</system-reminder>"]) {
    assert.equal(await submit(text), null);
  }
  for (const text of ["新对话接手", "新会话接手", "新对话接受", "<system-reminder>host</system-reminder><user_query>新对话接手 task:t1</user_query>"]) {
    const { stop } = await submit(text);
    assert.match(stop, /新建任务.*选择分组.*本地文件夹/);
    assert.equal(stop.split("\n").at(-1), first);
    assert.ok(!stop.includes(s.input.cwd));
    assert.doesNotMatch(stop, /private notes/);
  }
  assert.ok((await submit(first)).stop);
  assert.ok((await adapter.mcpClient.guardHandoff(s.input, s.config, "task", claim("s1"))).deny);
});

function claim(session) {
  return { action: "update", status: "in_progress", project_id: "P", id: "t1", session };
}

test("WorkBuddy verifies a fresh destination, then rechecks the exact task at PreToolUse", async t => {
  const s = await pending(t);
  const destination = { ...s.input, session_id: "s2", prompt: first };
  await sessionNotice(destination, s.ctx);
  assert.equal(await adapter.routeHandoff(destination, s.config), null);
  const check = (patch = {}, tool = "task") => adapter.mcpClient.guardHandoff(
    destination, s.config, tool, { ...claim("s2"), ...patch });
  assert.equal(await check(), null);
  for (const patch of [{ force: true }, { session: "s1" }, { id: "t2" }, { project_id: "Q" }, { status: "done" }]) {
    assert.ok((await check(patch)).deny);
  }
  assert.ok((await check({}, "task_handoff")).deny);
  const fetch = s.config.fetchImpl;
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/collab/tasks/t1")
    ? Response.json({ data: { id: "t1", project_id: "P", status: "pending_handoff",
      holder: { session: "competing" }, handoff: { to_subject_id: "alice" } } }) : fetch(url, init);
  assert.ok((await check()).deny);
  assert.ok((await adapter.routeHandoff(destination, s.config)).stop);
});

test("WorkBuddy rejects ambiguous, untrusted and mismatched prompts, including a missing workspace", async t => {
  const s = await pending(t, ["t1", "t2"]);
  await sessionNotice(s.input, s.ctx);
  const submit = (fields = {}) => adapter.routeHandoff({ ...s.input, prompt: "新对话接手 task:t1", ...fields }, s.config);
  for (const fields of [{ prompt: "新对话接手" }, { cwd: "/" }, { is_subagent: true }, { session_id: "default" },
    { prompt: first.replace("项目 P", "项目 Q") }, { prompt: "新对话接手 task:t9" }]) {
    assert.ok(!(await submit(fields)).stop.includes(first));
  }
  assert.equal(await submit({ prompt: "示例 <user_query>新对话接手 task:t1</user_query>" }), null);
  assert.equal((await submit()).stop.split("\n").at(-1), first);
});

test("WorkBuddy can resolve a delayed workspace on the destination's first prompt", async t => {
  const s = await pending(t);
  const firstTurn = await adapter.routeHandoff({ ...s.input, prompt: first }, s.config);
  assert.match(firstTurn.additionalContext, /everos_team_rules/);
  assert.equal(s.state().handoffReceipt.launch.task, "t1");
});

test("WorkBuddy command hooks consume the source turn, including when cwd is not ready", async t => {
  const { runHookScript } = await import("../../codex/tests/helpers/run-hook.js");
  const s = await pending(t);
  const env = { HOME: s.input.cwd, PLUGIN_DATA: s.config.dataDir, EVEROS_URL: s.config.url, EVEROS_KEY: s.config.key };
  const run = async (script, fields) => {
    const result = await runHookScript("../workbuddy/hooks/scripts/" + script + ".js", { ...s.input, ...fields }, env);
    assert.equal(result.stderr, "");
    assert.equal(result.code, 0);
    return result.json;
  };
  assert.equal((await run("recall", { prompt: "新对话接手", cwd: "/" })).continue, false);
  assert.equal((await run("recall", { prompt: "新对话接受" })).continue, false);
  await sessionNotice(s.input, s.ctx);
  await adapter.routeHandoff({ ...s.input, prompt: "新对话接手" }, s.config);
  const tool = { tool_name: "DeferExecuteTool", tool_input: { toolName: "mcp__everos__task", params: claim("s1") } };
  const denied = await run("tool-guard", tool);
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(s.engine.only("POST", "/api/v3/memories/search").length, 0);
});
