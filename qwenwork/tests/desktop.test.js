// Replay the QwenWork Desktop 2.8 hook transcript format via installed commands.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFakeEngine, KEY } from "../../claude-code/tests/helpers/fake-engine.js";
import { sandbox } from "../../claude-code/tests/helpers/run-hook.js";

const installer = fileURLToPath(new URL("../../scripts/install.mjs", import.meta.url));
function desktop(box) {
  const dir = path.join(box.home, ".qwenworkcn");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "settings.json");
  const settings = () => JSON.parse(fs.readFileSync(file));
  const env = { ...box.env, PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: path.dirname(box.home) };
  function install(action) {
    const args = [installer, action, "--hosts", "qwenwork"];
    return JSON.parse(execFileSync(process.execPath, args, { env })).hosts.qwenwork;
  }
  async function hook(event, fields, expectedLog = /^$/) {
    const command = settings().hooks[event].at(-1).hooks[0].command;
    const proc = spawn("/bin/sh", ["-c", command], { env, cwd: box.home });
    let err = "";
    proc.stderr.on("data", chunk => { err += chunk; });
    proc.stdout.resume();
    proc.stdin.end(JSON.stringify({ hook_event_name: event, session_id: "qw-test", cwd: box.home, ...fields }));
    assert.equal(await new Promise(resolve => proc.on("close", resolve)), 0);
    assert.match(err, expectedLog);
  }
  return { file, settings, install, hook };
}

test("install, update and remove only the managed hooks", () => {
  const app = desktop(sandbox());
  const prior = { hooks: { Stop: [{ hooks: [{ type: "command", command: "other" }] }] }, other: 123 };
  fs.writeFileSync(app.file, JSON.stringify(prior));
  const { connector } = app.install("install");
  const mcp = JSON.parse(fs.readFileSync(connector)).mcpServers.everos;
  const result = execFileSync(mcp.command, mcp.args, {
    env: { HOME: path.dirname(app.file), PATH: process.env.PATH },
    input: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", params: {}, id: 1 }) + "\n",
    timeout: 10000,
  });
  assert.ok(JSON.parse(result).result.tools.some(t => t.name === "everos_join"));
  app.install("update");
  assert.ok(app.install("check").enabled);
  assert.equal(app.settings().hooks.Stop.length, 2);
  app.install("uninstall");
  assert.deepEqual(app.settings(), prior);
  assert.ok(!fs.existsSync(connector));
});

test("Stop captures the newest turn, strips host context and respects upload off", async t => {
  const anchors = {};
  const engine = await startFakeEngine({ anchors });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  anchors["path=" + box.home] = "demo";
  const app = desktop(box);
  app.install("install");
  const file = path.join(box.home, "log.jsonl");
  const row = (type, uuid, content, stop_reason) => JSON.stringify({
    type, uuid, sessionId: "qw-test", timestamp: "2026-12-21T07:02:39.497Z",
    ...(type === "user" ? { promptId: uuid } : {}), message: { role: type, content, stop_reason },
  });
  const rows = [
    row("user", "p0", "previous"), row("assistant", "a0", "previous answer", "end_turn"),
    row("user", "p1", "<host_context>private workspace</host_context>use image tag12"),
    row("assistant", "tool", [{type:"tool_use", name:"Read", input:{path:"omitted"}}], "tool_use"),
    row("assistant", "a1", "run the test", "end_turn"),
  ];
  fs.writeFileSync(file, rows.join("\n") + "\n");
  const input = { transcript_path: file };
  await app.hook("UserPromptSubmit", { ...input, prompt: "<host_context>private</host_context>use image tag12" });
  await app.hook("Stop", input);
  await app.hook("Stop", input);
  const session = engine.sessions.get("qw-test");
  assert.equal(session?.agent, "qwenwork");
  assert.equal(session.project_id, "demo");
  const searches = engine.only("POST", "/api/v3/memories/search");
  assert.ok(searches.some(r => r.body.query.includes("tag12")));
  assert.ok(searches.every(r => !r.body.query.includes("private")));
  assert.deepEqual(session.turns.map(r => r.content), ["use image tag12", "run the test"]);
  await app.hook("UserPromptSubmit", { ...input, prompt: "everos off" });
  fs.appendFileSync(file, [row("user", "p2", "off prompt"), row("assistant", "a2", "off reply", "end_turn")].join("\n"));
  await app.hook("Stop", input);
  assert.equal(session.turns.length, 2);
});

test("a disabled host and a malformed settings file are left untouched", () => {
  const app = desktop(sandbox());
  for (const value of ['{"disableAllHooks":true}', '{broken']) {
    fs.writeFileSync(app.file, value);
    assert.throws(() => app.install("install"));
    assert.equal(fs.readFileSync(app.file, "utf8"), value);
  }
});

test("an unbound workspace cannot bypass project-only recording", async t => {
  const engine = await startFakeEngine({ assistantScope: { outside_projects: false, project_modes: {} } });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const app = desktop(box);
  app.install("install");
  const file = path.join(box.home, "chat.jsonl");
  fs.writeFileSync(file, [
    { type: "user", uuid: "u", promptId: "p", message: { role: "user", content: "private prompt" } },
    { type: "assistant", uuid: "a", message: { role: "assistant", content: "private reply" } },
  ].map(row => JSON.stringify(row)).join("\n"));
  await app.hook("Stop", { transcript_path: file }, /Automatic memory is off/);
  assert.ok(engine.only("GET", "/api/v3/me").some(r => (r.query.include ?? "").split(",").includes("assistant_scope")));
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
});

test("capture skips setup turns and incomplete host wrappers", async t => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const app = desktop(box);
  app.install("install");
  const file = path.join(box.home, "chat.jsonl");
  for (const content of ["<host_context>unfinished", "evr-inv-abcdefghijklmnop"]) {
    fs.writeFileSync(file, [
      { type: "user", uuid: "u", promptId: "p", message: { role: "user", content } },
      { type: "assistant", uuid: "a", message: { role: "assistant", content: "setup reply" } },
    ].map(row => JSON.stringify(row)).join("\n"));
    await app.hook("Stop", { transcript_path: file });
  }
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
});

test("installed QwenWork hints and setup filtering match desktop commands", async t => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const app = desktop(box);
  const { connector } = app.install("install");
  const lib = path.join(path.dirname(connector), "hooks/scripts/lib");
  const { statusLine, parseCommand } = await import(pathToFileURL(path.join(lib, "commands.js")));
  assert.match(statusLine({ upload: true }, {}), /everos off stops uploading/);
  assert.match(statusLine({ upload: false }, {}), /everos on turns it back on/);
  assert.equal(parseCommand("everos off").name, "off");
  assert.equal(parseCommand("everos pause"), null);

  const prompt = "<host_context>workspace</host_context>Please connect me to EverOS";
  const file = path.join(box.home, "setup.jsonl");
  fs.writeFileSync(file, [
    { type: "user", uuid: "u", promptId: "p", message: { role: "user", content: prompt } },
    { type: "assistant", uuid: "a", message: { role: "assistant", content: "setup response" } },
  ].map(row => JSON.stringify(row)).join("\n"));
  await app.hook("UserPromptSubmit", { prompt, transcript_path: file });
  await app.hook("Stop", { transcript_path: file });
  assert.equal(engine.only("POST", "/api/v3/memories/search").length, 0);
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
});

test("desktop hosts install together and can be removed independently", () => {
  const box = sandbox();
  const env = { ...box.env, PATH: process.env.PATH };
  function run(action, hosts) {
    const args = [installer, action, "--hosts", hosts];
    return JSON.parse(execFileSync(process.execPath, args, { env })).hosts;
  }
  const both = "workbuddy,qwenwork";
  const settings = dir => JSON.parse(fs.readFileSync(path.join(box.home, dir, "settings.json")));
  run("install", both);
  run("update", both);
  const status = run("check", both);
  assert.ok(status.workbuddy.enabled && status.qwenwork.enabled);
  assert.equal(settings(".workbuddy-ai").hooks.Stop.length, 1);
  assert.equal(settings(".qwenworkcn").hooks.Stop.length, 1);
  run("uninstall", "qwenwork");
  assert.ok(run("check", "workbuddy").workbuddy.enabled);
  assert.ok(!fs.existsSync(status.qwenwork.connector));
  run("uninstall", "workbuddy");
  assert.ok(!settings(".workbuddy-ai").hooks?.Stop);
});
