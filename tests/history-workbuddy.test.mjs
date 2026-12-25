import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { adapters } from "../scripts/history/adapters.mjs";
import { discover, stamp } from "../scripts/history/catalog.mjs";
import { localState, readSnapshot, transfer } from "../scripts/history/transfer.mjs";
import { preview } from "../scripts/history/tasks.mjs";
import { configure } from "../workbuddy/install.mjs";
import { KEY, startFakeEngine } from "../claude-code/tests/helpers/fake-engine.js";

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wb-history-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const vars = ["HOME", "EVEROS_SYNC_STATE_DIR", "PLUGIN_DATA", "CLAUDE_PLUGIN_DATA"];
  const before = Object.fromEntries(vars.map(key => [key, process.env[key]]));
  for (const key of vars) delete process.env[key];
  process.env.HOME = home;
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const workspace = path.join(home, "workspace");
  const sourceRoots = { workbuddy: path.join(home, "profile") };
  const dir = path.join(sourceRoots.workbuddy, "projects", "untrusted-folder-name");
  fs.mkdirSync(workspace);
  fs.mkdirSync(dir, { recursive: true });
  const time = Date.now() - 60000;
  const row = (role, text) => ({ type: "message", role, content: [{ type: "text", text }] });
  function write(id, events) {
    const file = path.join(dir, id + ".jsonl");
    fs.writeFileSync(file, events.map((r, index) => JSON.stringify({
      sessionId: id, cwd: workspace, id: "msg-" + index, timestamp: time + index, ...r,
    })).join("\n") + "\n");
    return file;
  }
  const list = async () => (await discover(workspace, ["workbuddy"], { sourceRoots, recent: true })).items;
  return { home, workspace, time, row, write, list };
}

test("WorkBuddy history uses live IDs, tool links and privacy filters", async t => {
  const { home, workspace, time, row, write, list } = fixture(t);
  const file = write("primary", [
    row("user", "<system-reminder>noise</system-reminder><user_query>run tests</user_query>"),
    { type: "reasoning", content: "hidden" },
    { type: "function_call", callId: "a", name: "Bash", arguments: '{"command":"npm test"}' },
    { type: "function_call_result", callId: "a", name: "Bash", output: { type: "text", text: "passed" } },
    row("assistant", "all good"),
    row("user", "install EverOS"), row("assistant", "hidden"),
    row("user", "review"), { type: "function_call", name: "DeferExecuteTool",
      arguments: JSON.stringify({ toolName: "mcp__everos__memory_purge", params: {} }) },
    row("assistant", "hidden"), { type: "context-usage", timestamp: time + 5000 },
  ]);
  const items = await list();
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.time, time + 9);
  const { transcript } = adapters.workbuddy;
  const scan = await readSnapshot(item, workspace, transcript);
  const opts = { agentId: "workbuddy", userId: "alice" };
  const tagged = transcript.scanToTaggedMessages(scan, opts);
  assert.deepEqual(tagged.map(t => t.message.content), ["run tests", "", "passed", "all good"]);
  assert.equal(tagged[1].message.tool_calls[0].id, tagged[2].message.tool_call_id);
  const dir = path.join(home, "installed");
  configure("install", fileURLToPath(new URL("../workbuddy", import.meta.url)), dir);
  const bridge = JSON.parse(fs.readFileSync(path.join(dir, "mcp.json"))).mcpServers.everos.args[0];
  const live = await import(pathToFileURL(path.join(path.dirname(bridge), "hooks/scripts/lib/transcript.js")));
  const current = await live.scanCompactions(file);
  assert.equal(scan.fileId, current.fileId);
  assert.deepEqual(tagged, live.scanToTaggedMessages(current, opts));
  fs.appendFileSync(file, "{}\n");
  await assert.rejects(readSnapshot(item, workspace, transcript), /changed/);
});

test("WorkBuddy validates workspace and session provenance and skips off intervals", async t => {
  const { home, workspace, row, write, list } = fixture(t);
  const user = row("user", "hello");
  const reply = row("assistant", "hi");
  const good = write("valid", [user, reply]);
  write("wrong", [{ ...user, cwd: home }, { ...reply, cwd: home }]);
  write("foreign", [{ ...user, sessionId: "elsewhere" }, reply]);
  write("side", [{ ...user, isSidechain: true }, reply]);
  write("root", [{ ...user, cwd: "/" }, reply]);
  write("absent", [{ ...user, cwd: undefined }, reply]);
  write("empty", []);
  write("off", [user, reply, row("user", "<user_query>everos off</user_query>"), row("user", "everos on"), reply]);
  fs.symlinkSync(good, path.join(path.dirname(good), "link.jsonl"));
  const items = await list();
  assert.deepEqual(items.map(i => i.id).sort(), ["off", "valid"]);
  const { transcript } = adapters.workbuddy;
  assert.equal(await readSnapshot(items.find(i => i.id === "off"), workspace, transcript), null);
  const item = items.find(i => i.id === "valid");
  write("valid", [user, reply, { ...user, cwd: home }]);
  await assert.rejects(readSnapshot({ ...item, stamp: stamp(item) }, workspace, transcript), /workspace/);
  write("valid", [user, { ...reply, sessionId: "other" }]);
  await assert.rejects(readSnapshot({ ...item, stamp: stamp(item) }, workspace, transcript), /session/i);
  fs.appendFileSync(write("valid", [user, reply]), "{");
  await assert.rejects(readSnapshot({ ...item, stamp: stamp(item) }, workspace, transcript), /Malformed/);
});

test("WorkBuddy review refuses mixed project roots and private intervals", async t => {
  const { workspace, row, write, list } = fixture(t);
  const nested = path.join(workspace, "nested");
  fs.mkdirSync(nested);
  write("mixed", [row("user", "one"), { ...row("user", "two"), cwd: nested }]);
  write("paused", [row("user", "everos pause"), row("user", "private"), row("user", "everos resume")]);
  const items = await list();
  const read = id => readSnapshot(items.find(item => item.id === id), workspace,
    adapters.workbuddy.transcript, dir => dir === workspace);
  await assert.rejects(read("mixed"), /another project/);
  assert.equal(await read("paused"), null);
});

test("WorkBuddy personal sync reuses the session and rejects a private interval", async t => {
  const { home, workspace, row, write, list } = fixture(t);
  write("wb-personal", [row("user", "test theme"), row("assistant", "blue")]);
  write("wb-private", [row("user", "everos off"), row("assistant", "not saved")]);
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const config = { url: engine.url, key: KEY, subject: "alice", dataDir: path.join(home, "data") };
  const items = await list();
  const item = items.find(i => i.id === "wb-personal");
  assert.ok(item);
  for (let i = 0; i < 2; i++) assert.equal((await transfer(item, workspace, config)).sent, 2);
  const session = engine.sessions.get(item.id);
  assert.equal(session.agent, "workbuddy");
  assert.equal(session.project_id, null);
  assert.deepEqual(session.turns.map(m => m.content), ["test theme", "blue"]);
  assert.equal(session.turns[1].sender_id, "workbuddy");
  assert.match((await transfer(items.find(i => i.id === "wb-private"), workspace, config)).skipped, /off/);
  assert.equal(engine.sessions.has("wb-private"), false);
});

test("WorkBuddy personal locks and local privacy decisions apply before upload", async t => {
  const { home, workspace, row, write, list } = fixture(t);
  write("locked", [row("user", "<user_query>everos personal</user_query>"), row("user", "private")]);
  const [item] = await list();
  const config = { assistant: "workbuddy", url: "http://localhost:8200", key: KEY };
  const local = () => localState(item, config, { allowProject: true });
  assert.equal(local().state.destination, "personal");
  const folder = path.join(home, ".everos2/plugins/workbuddy/state");
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "locked.json");
  for (const flags of [{ upload: false }, { hadOffGap: true }, { protectHistory: true },
    { turnAuth: { private: { privacyGen: 0, denied: true } } },
    { connKey: "another connection" }, { destination: "project", boundProject: { id: "other" } }]) {
    fs.writeFileSync(file, JSON.stringify({ upload: true, ...flags }));
    assert.ok(local().blocked, JSON.stringify(flags));
  }
  fs.writeFileSync(file, "{");
  assert.match(local().blocked, /unreadable/);
  fs.writeFileSync(file, JSON.stringify({ upload: true }));
  assert.equal(local().state.destination, "personal");
  write("locked", [row("user", "other")]);
  await assert.rejects(readSnapshot({ ...item, stamp: stamp(item) }, workspace, adapters.workbuddy.transcript), /privacy/);
});

test("a bad source cannot expand the preview to other assistants", async () => {
  for (const source of ["", "WORKBUDDY", "unsupported", "__proto__", null, ["workbuddy"]]) {
    await assert.rejects(preview({}, "/unused", 1, { source }), /Unknown history source/);
  }
});
