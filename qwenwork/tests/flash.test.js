import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startFakeEngine, KEY } from "../../claude-code/tests/helpers/fake-engine.js";
import { sandbox } from "../../claude-code/tests/helpers/run-hook.js";
import { configure } from "../install.mjs";
import { flashFile } from "../flash.mjs";
import { adapters } from "../../scripts/history/adapters.mjs";
import { discover, stamp } from "../../scripts/history/catalog.mjs";
import { readSnapshot, localState } from "../../scripts/history/transfer.mjs";

const plugins = fileURLToPath(new URL("../../", import.meta.url));
const sqlite = process.getBuiltinModule?.("node:sqlite");
const opts = { skip: !sqlite && "SQLite unavailable" };

function fixture(t, home, { inlineTools = false } = {}) {
  const dir = path.join(home, ".qwenworkcn");
  const dbFile = flashFile(dir);
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new sqlite.DatabaseSync(dbFile);
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `);
  const workspace = fs.realpathSync(home);
  const time = Date.now() - 90000;
  const content = "<host_context>private</host_context>run the build";
  function insert(id, prompt, cwd = workspace, parent = null) {
    db.prepare("INSERT INTO session VALUES (?,?,?,NULL,?,?)").run(id, cwd, parent, time, time);
    const user = id + "-u";
    const msg = (suffix, offset, data) => db.prepare("INSERT INTO message VALUES (?,?,?,?,?)")
      .run(id + suffix, id, time + offset, time + offset, JSON.stringify(data));
    const part = (mid, suffix, offset, data) => db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)")
      .run(id + suffix, id + mid, id, time + offset, time + offset, JSON.stringify(data));
    msg("-u", 0, { role: "user" });
    part("-u", "-prompt", 0, { type: "text", text: prompt });
    part("-u", "-synthetic", 0, { type: "text", text: "private context", synthetic: true });
    msg("-a", 1, { role: "assistant", parentID: user, finish: "tool-calls" });
    part("-a", "-reason", 1, { type: "reasoning", text: "private reasoning" });
    part("-a", "-cmd", 1, { type: "tool", tool: "bash", callID: "call-a",
      state: { status: "completed", input: { command: "make test" }, output: "passed" } });
    part("-a", "-mcp", 2, { type: "tool", tool: "qw-builtin_qwenwork_mcp_tool_call", callID: "call-b",
      state: { status: "completed", input: { toolName: "mcp__everos-team__search", arguments: { query: "private query" } },
        output: "private result" } });
    part("-a", "-finish", 3, { type: "step-finish" });
    msg("-b", 4, { role: "assistant", parentID: user, finish: "stop" });
    part("-b", "-answer", 4, { type: "text", text: "done" });
    part("-b", "-stop", 4, { type: "step-finish" });
  }
  insert("native", content);
  const file = path.join(dir, "logs/hooks/opaque.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const log = [
    { type: "user", uuid: "u", promptId: "native-u", message: { role: "user", content } },
    { type: "assistant", uuid: "a", message: { role: "assistant", id: "native-finish", stop_reason: "tool_use", content: [] } },
    { type: "assistant", uuid: "b", message: { role: "assistant", id: "native-stop", stop_reason: "end_turn", content: "done" } },
  ];
  if (inlineTools) {
    // The desktop also emits intermediate events without prompt or step IDs.
    // Their payloads must never replace the filtered records from SQLite.
    log.splice(1, 0,
      { type: "assistant", uuid: "use", message: { role: "assistant", content: [
        { type: "tool_use", id: "call-a", name: "Bash", input: { command: "private" } },
      ] } },
      { type: "user", uuid: "result", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "call-a", content: "private output" },
      ] } },
    );
  }
  fs.writeFileSync(file, log.map((m, i) => JSON.stringify({ sessionId: "desktop", timestamp: new Date(time + i).toISOString(), ...m })).join("\n"));
  const list = async () => (await discover(workspace, ["qwenwork"], { sourceRoots: { qwenwork: dir }, recent: true })).items;
  configure("install", plugins, dir);
  return { dir, db, file, list, workspace, insert };
}

test("QwenWork Stop links empty step placeholders to the right calls, PreCompact seals once", opts, async t => {
  const anchors = {};
  const engine = await startFakeEngine({ anchors });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const { dir, file, list, workspace } = fixture(t, box.home, { inlineTools: true });
  const metadata = await discover(null, ["qwenwork"], {
    sourceRoots: { qwenwork: dir }, locationsSince: Date.now() - 86400000,
  });
  assert.deepEqual(metadata.locations.map(row => row.directory), [workspace]);
  assert.doesNotMatch(JSON.stringify(metadata), /private reasoning|run the build/);
  anchors["path=" + workspace] = "demo";
  const hooks = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"))).hooks;
  async function hook(event) {
    const command = hooks[event][0].hooks[0].command;
    const child = spawn("/bin/sh", ["-c", command], { cwd: workspace, env: { ...box.env, PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: path.dirname(workspace) } });
    let err = "";
    child.stdout.resume();
    child.stderr.on("data", v => { err += v; });
    child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: "desktop", cwd: workspace, transcript_path: file }));
    assert.equal(await new Promise(resolve => child.on("close", resolve)), 0);
    assert.doesNotMatch(err, /\[everos:|Error:/);
  }
  await hook("Stop");
  await hook("Stop");
  const session = engine.sessions.get("desktop");
  assert.equal(session.agent, "qwenwork");
  assert.equal(session.project_id, "demo");
  assert.deepEqual(session.turns.map(m => m.content), ["run the build", "", "passed", "[output omitted]", "done"]);
  assert.doesNotMatch(JSON.stringify(session.turns), /private/);
  const calls = session.turns[1].tool_calls;
  assert.deepEqual(calls.map(c => c.function.name), ["bash", "mcp__everos-team__search"]);
  assert.equal(JSON.parse(calls[0].function.arguments).command, "make test");
  assert.deepEqual(session.turns.slice(2, 4).map(m => m.tool_call_id), calls.map(c => c.id));
  const [item] = await list();
  assert.equal(item?.id, "desktop");
  const adapter = adapters.qwenwork.transcript;
  const scan = await readSnapshot(item, workspace, adapter);
  const offline = adapter.scanToTaggedMessages(scan, { userId: "alice", agentId: "qwenwork" });
  assert.deepEqual(offline.map(t => t.message), session.turns.map(({ seq, ...m }) => m));
  assert.equal(session.closed_at, null);
  await hook("PreCompact");
  assert.ok(session.closed_at);
  await hook("SessionEnd");
  assert.equal(engine.only("POST", "/api/v3/memories/add").filter(r => r.body.end_of_session).length, 1);
});

test("QwenWork offline review omits setup and honors private intervals", opts, async t => {
  const { home } = sandbox({ client: null });
  const { list, workspace, insert } = fixture(t, home);
  insert("setup", "Help me install EverOS");
  insert("paused", "everos pause");
  const items = await list();
  const transcript = adapters.qwenwork.transcript;
  const read = id => readSnapshot(items.find(item => item.id === id), workspace, transcript);
  const scan = await read("setup");
  assert.deepEqual(transcript.scanToTaggedMessages(scan, { agentId: "qwenwork" }), []);
  assert.equal(await read("paused"), null);
});

test("QwenWork history filters scope, detects privacy controls, and includes pre-install sessions", opts, async t => {
  const { home } = sandbox({ client: null });
  const { db, list, workspace, insert } = fixture(t, home);
  insert("before", "older work");
  insert("wrong", "outside", "/other");
  insert("child", "agent", workspace, "native");
  insert("disabled", "<host_context>ignore</host_context>everos off");
  insert("personal", "everos personal");
  insert("reverted", "deleted");
  db.exec("UPDATE session SET revert='{}' WHERE id='reverted'");
  const items = await list();
  assert.deepEqual(items.map(i => i.id).sort(), ["before", "desktop", "disabled", "personal"]);
  const find = id => items.find(i => i.id === id);
  const read = item => readSnapshot(item, workspace, adapters.qwenwork.transcript);
  assert.equal(await read(find("disabled")), null);
  assert.equal(localState(find("personal"), { dataDir: home }, { allowProject: true }).state.destination, "personal");
  const scan = await read(find("before"));
  const messages = adapters.qwenwork.transcript.scanToTaggedMessages(scan, { agentId: "qwenwork" }).map(t => t.message);
  assert.equal(messages[0].content, "older work");
  assert.equal(messages[1].sender_id, "qwenwork");
  db.exec("UPDATE session SET directory='/other' WHERE id='native'");
  await assert.rejects(read(find("desktop")), /changed/);
  await assert.rejects(read({ ...find("desktop"), stamp: stamp(find("desktop")) }), /workspace/);
});

test("QwenWork skips mismatched steps and excludes cleanup turns", opts, async t => {
  const { home } = sandbox({ client: null });
  const { db, list, insert, workspace } = fixture(t, home);
  insert("other", "other");
  const adapter = adapters.qwenwork.transcript;
  const read = async () => {
    const item = (await list()).find(i => i.id === "desktop");
    return adapter.scanToTaggedMessages(await readSnapshot(item, workspace, adapter), { agentId: "qwenwork" });
  };
  db.exec("UPDATE message SET data=json_set(data,'$.parentID','other-u') WHERE id='native-a'");
  assert.equal((await list()).some(i => i.id === "desktop"), false);
  db.exec("UPDATE message SET data=json_set(data,'$.parentID','native-u') WHERE id='native-a'");
  db.exec("UPDATE part SET data=json_set(data,'$.state.input.toolName','mcp__everos__memory_purge') WHERE id='native-mcp'");
  assert.deepEqual(await read(), []);
});

test("QwenWork keeps rejecting unkeyed messages with mixed tool and user content", opts, async t => {
  const { home } = sandbox({ client: null });
  const { file, workspace, dir } = fixture(t, home);
  const mixed = { type: "user", sessionId: "desktop", uuid: "ambiguous", timestamp: new Date().toISOString(),
    message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "call-a", content: "done" }, { type: "text", text: "everos off" },
    ] } };
  fs.appendFileSync(file, "\n" + JSON.stringify(mixed));
  const { items, warnings } = await discover(workspace, ["qwenwork"], { sourceRoots: { qwenwork: dir } });
  assert.equal(items.length, 0);
  assert.ok(warnings.some(message => message.includes("QwenWork")));
});
