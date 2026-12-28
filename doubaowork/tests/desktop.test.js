// Test the actual installed runtime, with its own profile and a local HTTP engine.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";
import { tempDir } from "../../claude-code/tests/helpers/run-hook.js";

const installer = fileURLToPath(new URL("../../scripts/install.mjs", import.meta.url));
const submit = "UserPromptSubmit";
const stop = "Stop";

function desktop() {
  const home = fs.realpathSync(tempDir());
  const cwd = path.join(home, "a workspace");
  fs.mkdirSync(cwd);
  const env = { PATH: process.env.PATH, HOME: home, GIT_CEILING_DIRECTORIES: home };
  const run = (action) => {
    try {
      return JSON.parse(execFileSync(process.execPath, [installer, action, "--hosts", "doubaowork"],
        { env, encoding: "utf8" })).hosts.doubaowork;
    } catch (e) {
      if (!e.stdout) throw e;
      return JSON.parse(e.stdout).hosts.doubaowork;
    }
  };
  const report = run("install");
  assert.ok(report.ok, report.error);
  const runtime = path.dirname(report.connector);
  const plugin = path.join(home, "unpacked plugin");
  execFileSync("unzip", ["-q", report.archive, "-d", plugin]);
  const definitions = JSON.parse(fs.readFileSync(path.join(plugin, "com.doubao/hooks/hooks.json")));
  const connect = url => {
    const file = path.join(home, ".config/everos2/client.json");
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, JSON.stringify({ url, key: KEY, subject: "alice" }));
  };
  const hook = (event, extra, legacy = false) => new Promise((resolve, reject) => {
    const input = { session_id: "test", turn_id: "A", cwd, hook_event_name: event, ...extra };
    const command = definitions.hooks[event][0].hooks[0].command;
    const cmd = legacy ? command.replace(" --capture-tools", "") : command;
    const child = spawn("/bin/sh", ["-c", cmd], { cwd, env: { ...env, PLUGIN_ROOT: plugin }, timeout: 10000 });
    let out = "", err = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { err += chunk; });
    child.on("error", reject);
    child.on("close", code => code || err ? reject(new Error(err || "Hook failed")) : resolve(out));
    child.stdin.end(JSON.stringify(input) + "\n");
  });
  return { home, cwd, env, plugin, report, run, runtime, hook, connect };
}

test("Doubao Work prepares a personal ZIP and preserves unrelated or edited files", () => {
  const { run, plugin, report, runtime } = desktop();
  assert.ok(!report.enabled);
  assert.match(report.state, /manual/);
  const connector = JSON.parse(fs.readFileSync(report.connector)).mcpServers.everos;
  assert.deepEqual(connector.args, [path.join(runtime, "mcp.js")]);
  assert.equal(connector.env, undefined);
  for (const name of ["handoff", "project-memory", "everos-manage", "import-history"]) {
    const skill = fs.readFileSync(path.join(plugin, "skills", name, "SKILL.md"), "utf8");
    assert.ok(skill.startsWith("---\nname: " + name + "\n"));
    assert.match(skill, /metadata:\n  display_name:/);
    if (name === "import-history") assert.match(skill, /--host doubaowork/);
  }
  assert.ok(run("check").ok);
  assert.ok(run("update").ok);
  fs.writeFileSync(path.join(runtime, "mcp.js"), "user change");
  assert.equal(run("update").ok, false);
  assert.equal(run("uninstall").ok, false);
  fs.copyFileSync(fileURLToPath(new URL("../../claude-code/mcp.js", import.meta.url)), path.join(runtime, "mcp.js"));
  const extra = path.join(runtime, "keep.txt");
  fs.writeFileSync(extra, "personal");
  for (const action of ["check", "update", "uninstall"]) assert.equal(run(action).ok, false);
  assert.equal(fs.readFileSync(extra, "utf8"), "personal");
  fs.unlinkSync(extra);
  assert.ok(run("uninstall").ok);
  assert.ok(!fs.existsSync(report.connector));
  assert.ok(run("uninstall").ok);
  assert.equal(run("check").ok, false);
});

test("the installed ZIP records a project turn and runs shared follow-up work once", async t => {
  const { hook, cwd, connect, home, env } = desktop();
  env.EVEROS_PLUGIN_CONSOLIDATE_COUNT = "1";
  const engine = await startFakeEngine({
    anchors: { ["path=" + cwd]: "flight" },
    assistantScope: { outside_projects: false, project_modes: { flight: "collab" } },
    memoriesFn: ({ type }) => type === "experience"
      ? [{ id: "leaf", type, source: { subject: "alice", session: "previous" } }] : [],
  });
  t.after(() => engine.close());
  connect(engine.url);
  const prompt = "What did we choose for the next release image and why?";
  const response = await hook(submit, { prompt });
  assert.equal(response, "");
  assert.equal(engine.requests.filter(r => r.path.endsWith("/memories/search")).length, 0);
  const reply = { last_assistant_message: "Use cedar." };
  await hook(stop, { ...reply, turn_id: "other" });
  await hook(stop, { ...reply, cwd: home });
  assert.equal(engine.sessions.has("dbw-test"), false);
  await hook(stop, reply);
  const session = engine.sessions.get("dbw-test");
  assert.equal(session.project_id, "flight");
  await hook(stop, reply);
  assert.deepEqual(session.turns.map(m => [m.role, m.content]), [["user", prompt], ["assistant", "Use cedar."]]);
  assert.equal(session.turns[1].sender_id, "doubaowork");
  assert.equal(engine.requests.filter(r => r.path.endsWith("/memories/add")).length, 1);
  const afterWrite = engine.requests.slice(engine.requests.findIndex(r => r.path.endsWith("/memories/add")) + 1);
  assert.deepEqual(afterWrite.filter(r => r.path.endsWith("/memories")).map(r => r.query.type).sort(),
    ["constraint", "experience", "state"], "the shared consolidation check runs once");
  assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 1);
  const activity = afterWrite.filter(r => r.path.endsWith("/collab/projects/flight/activity"));
  assert.equal(activity.length, 1);
  assert.equal(activity[0].body.session, "dbw-test");
  assert.equal(activity[0].body.agent, "doubaowork");
  assert.ok(!JSON.stringify(activity[0].body).includes(prompt));
  const before = engine.requests.length;
  assert.equal(await hook(submit, { prompt, turn_id: "switch", cwd: home }), "");
  assert.equal(engine.requests.length, before);
  await hook(submit, { prompt, session_id: "outside", cwd: home });
  await hook(stop, { ...reply, session_id: "outside", cwd: home });
  assert.equal(engine.sessions.has("dbw-outside"), false);
  assert.equal(engine.requests.filter(r => r.path.endsWith("/activity")).length, 1);
});

test("a failed write stays retryable and cannot trigger consolidation or activity", async t => {
  const { hook, cwd, connect, env } = desktop();
  const engine = await startFakeEngine({ anchors: { ["path=" + cwd]: "flight" } });
  t.after(() => engine.close());
  connect(engine.url);
  const reply = { last_assistant_message: "Rerun the release checks." };
  await hook(submit, { prompt: "What should we do after changing the release image?" });
  engine.setFailAdd(() => "fail");
  await hook(stop, reply);
  assert.ok(engine.only("POST", "/api/v3/memories/add").length);
  assert.equal(engine.only("GET", "/api/v3/memories").length, 0);
  assert.equal(engine.only("POST", "/api/v3/collab/projects/flight/activity").length, 0);
  engine.setFailAdd(null);
  env.EVEROS_PLUGIN_CONSOLIDATE_AUTO = "0";
  await hook(stop, reply);
  assert.equal(engine.sessions.get("dbw-test").turns.length, 2);
  assert.equal(engine.only("GET", "/api/v3/memories").length, 0);
  assert.equal(engine.only("POST", "/api/v3/collab/projects/flight/activity").length, 1);
});

test("rejects malformed events, setup messages, credentials and stops after off", async t => {
  const { hook, connect } = desktop();
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  connect(engine.url);
  const prompt = "What are our agreed test conditions?";
  for (const bad of [{session_id: ""}, {turn_id: null}, {turn_id: "x".repeat(257)}, {session_id: {}},
    {cwd: "relative"}, {prompt: ""}, {prompt: 3}, {prompt: "install EverOS"}, {prompt: KEY},
    {hook_event_name: stop}]) await hook(submit, {prompt, ...bad});
  assert.equal(engine.requests.length, 0);
  await hook(submit, {prompt});
  const response = JSON.parse(await hook(submit, {prompt: "everos off", turn_id: "pause"}));
  assert.equal(response.decision, "block");
  assert.ok(response.reason);
  await hook(stop, {last_assistant_message: "Late result"});
  assert.equal(engine.sessions.has("dbw-test"), false);
});

test("a changed account cannot receive an earlier prompt", async t => {
  const { hook, connect } = desktop();
  const a = await startFakeEngine();
  const b = await startFakeEngine();
  t.after(() => Promise.all([a.close(), b.close()]));
  connect(a.url);
  await hook(submit, { prompt: "Remember the environment for tomorrow's trial." });
  assert.ok(a.requests.some(r => r.path === "/api/v3/me" && (r.query.include ?? "").split(",").includes("assistant_scope")));
  connect(b.url);
  await hook(stop, { last_assistant_message: "Only on the first account." });
  assert.equal(b.requests.length, 0);
  assert.equal(a.sessions.has("dbw-test"), false);
});

test("overlapping turns pair by ID even when Stop arrives out of order", async t => {
  const { hook, connect } = desktop();
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  connect(engine.url);
  await hook(submit, { prompt: "Question about cedar" });
  await hook(submit, { prompt: "Question about pine", turn_id: "B" });
  await hook(stop, { last_assistant_message: "Pine answer", turn_id: "B" });
  await hook(stop, { last_assistant_message: "Cedar answer" });
  const turns = engine.sessions.get("dbw-test").turns;
  assert.deepEqual(turns.map(m => m.content), [
    "Question about pine", "Pine answer", "Question about cedar", "Cedar answer",
  ]);
  assert.equal(new Set(turns.map(m => m.message_id)).size, 4);
});

test("only completed main-agent tools appended during this specific turn are captured", async t => {
  const { home, hook, connect } = desktop();
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  connect(engine.url);
  const input = { session_id: "12345678901234567" };
  const system = path.join(home, "Library/Application Support/DoubaoWork/Default/.doubaowork/agent_mode/workspace",
    ".sessions", input.session_id, "agents/m_one/system");
  fs.mkdirSync(system, {recursive:true});
  const prompt = "Check the repository status";
  const trace = path.join(system, "trajectory.jsonl");
  const call = (name, command, id, content) => [
    { role: "assistant", tool_calls: [{ type: "function", id, function: { name, arguments: { command } } }] },
    { role: "tool", tool_call_id: id, content },
  ].map(r => JSON.stringify(r) + "\n").join("");
  fs.writeFileSync(path.join(system, "assignment.md"),
    "# Assignment\n- Agent ID: m_one\n- Role: main\n- Assigned by: user\n\n## [" + new Date().toISOString() + "] Request\n" + prompt);
  fs.writeFileSync(trace, call("Bash", "unrelated", "prior", "earlier reply"));
  await hook(submit, { ...input, prompt });
  fs.appendFileSync(trace, call("Bash", "git status", "fresh", "clean"));
  const reply = { ...input, last_assistant_message: "No pending changes." };
  await hook(stop, reply);
  await hook(stop, reply);
  const turns = engine.sessions.get("dbw-" + input.session_id).turns;
  assert.deepEqual(turns.map(m => m.content), [prompt, "", "clean", "No pending changes."]);
  assert.equal(turns[1].tool_calls[0].function.name, "Bash");
  assert.equal(turns[2].tool_call_id, "fresh");
  assert.doesNotMatch(JSON.stringify(turns), /earlier reply|unrelated/);

  // Updating the local runtime alone must not expand an older ZIP's scope.
  await hook(submit, { ...input, turn_id: "old", prompt }, true);
  fs.appendFileSync(trace, call("Bash", "legacy command", "old", "legacy output"));
  await hook(stop, { ...reply, turn_id: "old" }, true);
  assert.equal(turns.length, 6);
  assert.doesNotMatch(JSON.stringify(turns), /legacy output|legacy command/);

  await hook(submit, { ...input, turn_id: "B", prompt });
  fs.writeFileSync(trace, call("Bash", "unexpected", "stale", "do not use"));
  await hook(stop, { ...reply, turn_id: "B" });
  assert.equal(turns.length, 8);
  assert.doesNotMatch(JSON.stringify(turns), /do not use/);
});

test("optional lifecycle probe is isolated and records only timestamps and event names", () => {
  const { home, env, plugin, report } = desktop();
  const diagnostic = path.join(home, "diagnostic");
  execFileSync("unzip", ["-q", report.diagnosticArchive, "-d", diagnostic]);
  const hooks = dir => JSON.parse(fs.readFileSync(path.join(dir, "com.doubao/hooks/hooks.json"))).hooks;
  assert.deepEqual(Object.keys(hooks(plugin)), [submit, stop]);
  assert.equal(fs.existsSync(path.join(diagnostic, "skills")), false);
  const events = hooks(diagnostic);
  for (const name of [submit, stop, "PreToolUse", "PostToolUse"]) {
    execFileSync("/bin/sh", ["-c", events[name][0].hooks[0].command],
      { input: '{"prompt":"secret"}', env: { ...env, PLUGIN_ROOT: diagnostic } });
  }
  const data = fs.readFileSync(path.join(home, ".everos-doubao-events.jsonl"), "utf8");
  const rows = data.trim().split("\n").map(l => JSON.parse(l));
  assert.equal(rows.length, 4);
  assert.doesNotMatch(data, /secret|prompt"/);
  assert.ok(rows.every(row => Object.keys(row).length === 2 && row.event in events && Number.isFinite(Date.parse(row.at))));
});

test("connector lookups reach capture while setup and credentials stay private", async t => {
  const { hook, connect, cwd } = desktop();
  const engine = await startFakeEngine({ anchors: { ["path=" + cwd]: "flight" } });
  t.after(() => engine.close());
  connect(engine.url);
  const prompts = [
    "示例应用为什么要采用多 Agent？请列出依据。仅查本机 everos 连接器中 sample-project 的项目记忆，不使用云端的 team-search，不读本地仓库或执行终端命令。",
    "有哪些任务等我接手？仅查询本机 everos 连接器中的 sample-project 项目，不要认领、改动或发送消息。",
  ];
  for (const [index, prompt] of prompts.entries()) {
    const turn_id = "lookup-" + index;
    await hook(submit, { turn_id, prompt });
    await hook(stop, { turn_id, last_assistant_message: "Answer " + index });
  }
  const searches = engine.requests.filter(r => r.path.endsWith("/memories/search"));
  assert.equal(searches.length, 0);
  const session = engine.sessions.get("dbw-test");
  assert.deepEqual(session.turns.map(t => t.content), [prompts[0], "Answer 0", prompts[1], "Answer 1"]);
  const count = engine.requests.length;
  for (const [i, prompt] of ["配置 EverOS 连接器", "用 EverOS 连接器查任务 " + KEY].entries()) {
    await hook(submit, { turn_id: "private-" + i, prompt });
    await hook(stop, { turn_id: "private-" + i, last_assistant_message: "Private reply" });
  }
  assert.equal(engine.requests.length, count);
  assert.equal(session.turns.length, 4);
});

test("live and archive readers exclude the same non-public reply markup and preserve user quotes", async t => {
  const { parseTrace } = await import("../hooks/scripts/lib/trajectory.mjs");
  const { hook, connect } = desktop();
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  connect(engine.url);
  const prompt = "What does <host_context>example</host_context> mean?";
  for (const tag of ["", "system-reminder", "host_context", "thinking", "reasoning"]) {
    const turn_id = tag || "normal";
    const text = tag ? "<" + tag + ">internal</" + tag + ">Response" : "Visible response";
    const history = parseTrace(Buffer.from(JSON.stringify({ role:"assistant", content:text })), "t", Date.now());
    assert.equal(history.answer, tag ? undefined : text);
    await hook(submit, { prompt, turn_id });
    await hook(stop, { last_assistant_message:text, turn_id });
  }
  assert.deepEqual(engine.sessions.get("dbw-test").turns.map(row=>row.content), [prompt, "Visible response"]);
});

test("installed Doubao ZIP blocks handoff commands when it cannot verify a workspace or recipient", async t => {
  const { hook, connect } = desktop();
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  connect(engine.url);
  const prompt = "新对话接手";
  for (const extra of [{cwd:"relative"}, {session_id:""}, {is_subagent:true}, {agent_type:"subagent"}]) {
    assert.equal(JSON.parse(await hook(submit, {prompt, ...extra})).decision, "block");
  }
  assert.equal(engine.requests.length, 0);
  const result = JSON.parse(await hook(submit, {prompt, agent_type:"main", agent_id:"m_one"}));
  assert.equal(result.decision, "block");
  assert.ok(engine.requests.some(r => r.path.endsWith("/me")));
  assert.ok(!engine.requests.some(r => /tasks|handoff|memories\/add/.test(r.path)));
});
