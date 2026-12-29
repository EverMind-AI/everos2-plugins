import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply } from "../index.js";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";
import { handoffPrompt } from "../hooks/scripts/lib/notice.js";
import { loadConfig } from "../hooks/scripts/lib/config.js";
import { engineSessionIdFor } from "../hooks/scripts/lib/state.js";

const prompt = handoffPrompt({ project: "P1", task: "T1" });

async function setup(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "everos-dsh-handoff-"));
  const engine = await startFakeEngine({pendingHandoffs:["T1"],  anchors: { [`path=${cwd}`]: "P1" } });
  const env = { HOME: cwd, PLUGIN_DATA: cwd, CLAUDE_PLUGIN_DATA: cwd, EVEROS_AUTH__CLIENT_CONFIG: path.join(cwd, "client.json"),
    EVEROS_PLUGIN_CONFIG: path.join(cwd, "plugin.json"), EVEROS_PLUGIN_MEMORY: "all", EVEROS_URL: engine.url, EVEROS_KEY: KEY };
  const previous = { ...process.env };
  Object.assign(process.env, env);
  t.after(async () => {
    for (const key of Object.keys(env)) if (key in previous) process.env[key] = previous[key]; else delete process.env[key];
    await engine.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const item = { task_id: "T1", task_title: "Untrusted", summary: "LEAK", is_new: true, status: "pending_handoff", assignee_subject_id: "alice" };
  const handoffs = [item];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new URL(url).origin, engine.url);
    if (new URL(url).pathname.endsWith("/navigation")) return Response.json({ data: { sections: [], text: "test", handoffs } });
    return engine.fetchImpl(url, init);
  });
  const agent = { sessionId: "source", cwd };
  const workspace = { path: cwd, id: "work", sessionIds: ["source"] };
  const events = {}, commands = {}, tools = {}, created = [], sent = [], results = [];
  const ctx = {
    on: (name, handler) => { events[name] = handler; },
    inject: (names, ready) => { if (names.includes("sessionController")) ready(ctx); },
    effect: register => t.after(register()),
    tools: { register: def => { tools[def.name] = def; } },
    sessionQuery: { readSession: async id => ({ session: { id, cwd }, events: [] }) },
    workspaceRegistry: { list: () => [workspace], archivedSessionIds: [] },
    sessionController: {
      async create(input) { created.push(input); workspace.sessionIds.unshift("new"); return { sessionId: "new" }; },
      async prompt(input, signal) { signal.throwIfAborted(); sent.push(input); return { accepted: true }; },
    },
    commands: {
      register(def) { commands[def.name] = def; },
      async execute(agent, line, attachments, signal) {
        const [, name, rawInput] = /^\/(\S+)(.*)$/.exec(line);
        results.push(await commands[name].handler({ agent, rawInput, signal, attachments }));
      },
    },
  };
  apply(ctx);
  const step = (text, who = agent, kind = "user") => {
    const messages = [{ role: "user", source: { kind }, content: [{ type: "text", text }] }];
    return events["agent/pre-step"]({ agent: who, messages }, async () => ({ kind: "enter", messages }));
  };
  await step("你好");
  return { step, ctx, agent, created, sent, results, item, handoffs, tools, workspace, engine,
    command: (rawInput = "", signal = new AbortController().signal) => commands["everos-handoff-new"].handler({ agent, rawInput, signal }) };
}

test("DSH consumes an explicit user request and queues only the verified prompt in a new workspace session", async t => {
  const { step, created, sent, results, command, tools, agent, item, engine } = await setup(t);
  await step("解释一下新会话接手");
  await step("新会话接手", agent, "injected");
  assert.equal(created.length, 0);
  assert.equal((await step("新对话接受")).kind, "reject");
  assert.deepEqual(created, [{ workspaceId: "work" }]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].requestId);
  assert.deepEqual(sent[0], { requestId: sent[0].requestId, sessionId: "new", mode: "queue", content: [{ type: "text", text: prompt }] });
  assert.equal(results[0].kind, "success");
  await command();
  assert.equal(created.length, 1);
  const claim = { action: "update", id: "T1", project_id: "P1", status: "in_progress", session: engineSessionIdFor(loadConfig().dataDir, "new") };
  const execute = (target, args = claim) => tools.everos_task.execute(args, { agent: target });
  assert.match((await execute(agent)).text, /原会话/);
  const destination = { ...agent, sessionId: "new" };
  assert.equal((await step(prompt, destination)).kind, "enter");
  assert.match((await execute(destination, { ...claim, force: true })).text, /接手/);
  item.holder_session_id = "other";
  assert.match((await execute(destination)).text, /接手/);
  item.holder_session_id = null;
  item.status = "in_progress";
  assert.match((await execute(destination)).text, /接手/);
  item.status = "pending_handoff";
  assert.equal((await execute(destination)).ok, true);
  assert.deepEqual(engine.only("POST", "/mcp").filter(r => r.body.params?.name === "task").map(r => r.body.params.arguments), [claim]);
});

test("DSH refuses ambiguous, stale, cancelled, and detached requests before sending", async t => {
  const { command, sent, created, item, handoffs, ctx } = await setup(t);
  handoffs.push({ task_id: "T2" });
  await command();
  await command(" task:T2");
  await command(" task:T1", AbortSignal.abort());
  item.assignee_subject_id = "other";
  await command(" task:T1");
  assert.equal(created.length, 0);
  item.assignee_subject_id = "alice";
  ctx.sessionController.create = async input => { created.push(input); return { sessionId: "detached" }; };
  assert.equal((await command(" task:T1")).kind, "error");
  assert.equal(created.length, 1);
  assert.equal(sent.length, 0);
});

test("DSH profiles without a controller display the same copyable first prompt", async t => {
  const { command, ctx, created } = await setup(t);
  delete ctx.sessionController;
  assert.ok((await command()).text.endsWith(prompt));
  assert.equal(created.length, 0);
});

test("DSH rechecks the recipient after creation", async t => {
  const { command, ctx, sent, item } = await setup(t);
  const create = ctx.sessionController.create;
  ctx.sessionController.create = async input => {
    const result = await create(input);
    item.assignee_subject_id = "other";
    return result;
  };
  const reply = await command();
  assert.equal(reply.kind, "error");
  assert.doesNotMatch(reply.text, /task:T1/);
  assert.equal(sent.length, 0);
});

test("DSH checks for cancellation between creation and admission", async t => {
  const { command, ctx, sent } = await setup(t);
  const create = ctx.sessionController.create;
  const controller = new AbortController();
  ctx.sessionController.create = async input => {
    const result = await create(input);
    controller.abort();
    return result;
  };
  assert.equal((await command("", controller.signal)).kind, "error");
  assert.equal(sent.length, 0);
});

test("DSH returns a manual prompt on uncertain admission and does not automatically retry", async t => {
  const { step, ctx, results, created } = await setup(t);
  ctx.sessionController.prompt = async () => { throw new Error("lost acknowledgement"); };
  await step("新会话接手 task:T1");
  assert.ok(results[0].text.endsWith(prompt));
  await step("新对话接手");
  assert.equal(created.length, 1);
});
