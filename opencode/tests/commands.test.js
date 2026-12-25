import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EverosPlugin } from "../index.js";
import { loadConfig } from "../hooks/scripts/lib/config.js";
import { readStateDetail } from "../hooks/scripts/lib/state.js";
import * as transcript from "../hooks/scripts/lib/transcript.js";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";

const controls = ["confirm", "off", "on", "personal", "status", "sync", "web"];

test("OpenCode publishes every control and its project skill through host configuration", async () => {
  const plugin = await EverosPlugin({ directory: "/tmp" });
  const config = { command: { other: { template: "unchanged" } }, skills: { paths: ["/existing"] } };
  await plugin.config(config);
  await plugin.config(config);
  for (const name of controls) {
    assert.ok(config.command[`everos:${name}`].description);
    assert.equal(config.command[`everos:${name}`].template, name === "web" ? "/everos:web $ARGUMENTS" : `everos ${name} $ARGUMENTS`);
  }
  assert.deepEqual(config.command.other, { template: "unchanged" });
  assert.equal(config.skills.paths.length, 2);
  assert.ok(fs.existsSync(path.join(config.skills.paths[1], "everos-manage/SKILL.md")));
  assert.ok(fs.existsSync(path.join(config.skills.paths[1], "handoff/SKILL.md")));
  assert.ok(fs.existsSync(path.join(config.skills.paths[1], "project-memory/SKILL.md")));
});

test("native controls act on the requested session and stop before the model runs", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-command-"));
  const saved = { HOME: process.env.HOME, EVEROS_URL: process.env.EVEROS_URL, EVEROS_KEY: process.env.EVEROS_KEY };
  process.env.HOME = home;
  delete process.env.EVEROS_URL;
  delete process.env.EVEROS_KEY;
  const history = [{ info: { id: "u-before-on", role: "user", time: { created: 1797000000000 } }, parts: [{ type: "text", text: "private while off" }] }];
  const calls = [];
  const receipts = [];
  const plugin = await EverosPlugin({ directory: home, client: { tui: { showToast: async (args) => { receipts.push(args.body); return { data: true }; } }, session: { messages: async (args) => { calls.push(args); return { data: history }; } } } });
  const invoke = (name, sessionID = "one", args = "") => plugin["command.execute.before"]({ command: `everos:${name}`, sessionID, arguments: args }, { parts: [] });
  try {
    await assert.rejects(invoke("off"), /upload is off/);
    assert.match(receipts[0].message, /upload is off/);
    assert.equal(receipts[0].variant, "info");
    const config = loadConfig();
    assert.equal(readStateDetail(config.dataDir, "one").state.upload, false);
    assert.equal(readStateDetail(config.dataDir, "two").state.upload, true);
    await assert.rejects(invoke("status"), /off/i);
    assert.equal(calls.length, 0, "off/status do not fetch history");
    await assert.rejects(invoke("on"), /upload is on again/);
    assert.deepEqual(calls[0].path, { id: "one" });
    const state = readStateDetail(config.dataDir, "one").state;
    assert.equal(state.upload, true);
    assert.ok(state.privacyFloor, "on starts after the real off-period history");
    await assert.rejects(invoke("off", ""), /session/i);
    await assert.rejects(invoke("off", "two", "unexpected"), /Usage/);
    assert.equal(readStateDetail(config.dataDir, "two").state.upload, true);
    await plugin["command.execute.before"]({ command: "other", sessionID: "one", arguments: "" }, { parts: [] });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("explicit host history is not truncated to the live buffer capacity", async () => {
  const messages = Array.from({ length: 1202 }, (_, i) => ({ id: `history-${i}`, role: i % 2 ? "assistant" : "user", content: `message ${i}`, ts: 1797000000000 + i }));
  (transcript.replaceHistoryMessages ?? transcript.recordHistoryMessages)("complete-history", messages);
  const scan = await transcript.scanCompactions("complete-history");
  assert.equal(scan.turnOrder.length, messages.length / 2);
});

test("native compaction identity survives full history refresh and restart", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-compaction-"));
  const engine = await startFakeEngine();
  const saved = { HOME: process.env.HOME, EVEROS_URL: process.env.EVEROS_URL, EVEROS_KEY: process.env.EVEROS_KEY };
  Object.assign(process.env, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const history = [
    { info: { id: "cmp-user", role: "user", time: { created: 1797000000000 } }, parts: [{ type: "text", text: "Remember the decision" }] },
    { info: { id: "cmp-answer", role: "assistant", time: { created: 1797000000001 } }, parts: [{ type: "text", text: "The decision is saved" }] },
    { info: { id: "cmp-trigger", role: "user", time: { created: 1797000000002 } }, parts: [{ type: "compaction", auto: true }] },
    { info: { id: "cmp-summary", role: "assistant", summary: true, finish: "stop", time: { created: 1797000000003 } }, parts: [{ type: "text", text: "Summary of the decision" }] },
  ];
  const client = { session: { messages: async () => ({ data: history }) } };
  try {
    let plugin = await EverosPlugin({ directory: home, client });
    await plugin.event({ event: { type: "session.compacted", properties: { sessionID: "compacted-session" } } });
    const before = await transcript.scanCompactions("compacted-session");
    assert.equal(before.compactions.length, 1);
    assert.equal(before.compactions[0].summary, "Summary of the decision");
    assert.equal(before.compactions[0].entryIndex, 3);
    const invokeSync = () => plugin["command.execute.before"]({ command: "everos:sync", sessionID: "compacted-session", arguments: "" }, { parts: [] });
    await assert.rejects(invokeSync(), /synced/);
    assert.deepEqual((await transcript.scanCompactions("compacted-session")).compactions, before.compactions);
    transcript.clearSessionBuffer("compacted-session");
    plugin = await EverosPlugin({ directory: home, client });
    await assert.rejects(invokeSync(), /synced/);
    assert.deepEqual((await transcript.scanCompactions("compacted-session")).compactions, before.compactions);
    const sent = engine.only("POST", "/api/v3/memories/add").flatMap((r) => r.body.messages);
    const compactions = sent.filter((m) => m.role === "compaction");
    assert.ok(compactions.length > 0);
    assert.ok(compactions.every((m) => m.message_id === before.compactions[0].id));
    assert.ok(!sent.some((m) => m.role === "assistant" && m.content === "Summary of the decision"));
  } finally {
    await engine.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    transcript.clearSessionBuffer("compacted-session");
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("off/on excludes private history until explicit sync, including after a host restart", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-history-"));
  const engine = await startFakeEngine();
  const saved = { HOME: process.env.HOME, EVEROS_URL: process.env.EVEROS_URL, EVEROS_KEY: process.env.EVEROS_KEY };
  Object.assign(process.env, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const history = [];
  const add = (id, role, text) => history.push({ info: { id, role, time: { created: 1797000000000 + history.length } }, parts: [{ type: "text", text }] });
  add("pre-u", "user", "Before plugin installation");
  add("pre-a", "assistant", "An earlier answer");
  const client = { session: { messages: async () => ({ data: history }) } };
  let plugin = await EverosPlugin({ directory: home, client });
  const invoke = (name) => plugin["command.execute.before"]({ command: `everos:${name}`, sessionID: "history-session", arguments: "" }, { parts: [] });
  try {
    await assert.rejects(invoke("off"), /upload is off/);
    add("private-u", "user", "OFF_PERIOD_PRIVATE");
    add("private-a", "assistant", "OFF_PERIOD_ANSWER");
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "history-session" } } });
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
    await assert.rejects(invoke("on"), /upload is on again/);
    transcript.clearSessionBuffer("history-session");
    plugin = await EverosPlugin({ directory: home, client });
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "history-session" } } });
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0, "resume cannot replay the off period");
    add("fresh-u", "user", "A new visible question");
    await plugin["chat.message"]({ sessionID: "history-session", messageID: "fresh-u" }, { message: { time: { created: history.at(-1).info.time.created } }, parts: history.at(-1).parts });
    await plugin["experimental.chat.system.transform"]({ sessionID: "history-session" }, { system: [] });
    add("fresh-a", "assistant", "A new visible answer");
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "history-session" } } });
    const automatic = engine.only("POST", "/api/v3/memories/add");
    assert.ok(automatic.length > 0);
    assert.deepEqual(automatic.flatMap((r) => r.body.messages.map((m) => m.message_id)), ["fresh-u", "fresh-a"]);
    await assert.rejects(invoke("sync"), /synced \d+ of 6 local messages/);
    const uploaded = engine.only("POST", "/api/v3/memories/add").flatMap((r) => r.body.messages);
    assert.ok(uploaded.some((m) => m.content === "OFF_PERIOD_PRIVATE"));
    assert.ok(uploaded.some((m) => m.content === "Before plugin installation"));
    const payloads = new Map(uploaded.map((m) => [m.message_id, JSON.stringify(m)]));
    await assert.rejects(invoke("sync"), /synced \d+ of 6 local messages/);
    for (const message of engine.only("POST", "/api/v3/memories/add").flatMap((r) => r.body.messages)) {
      assert.equal(JSON.stringify(message), payloads.get(message.message_id), "replay has identical message identity and content");
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await engine.close();
    transcript.clearSessionBuffer("history-session");
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("failed full-history reads and a concurrent off cannot enable or sync a session", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-history-fail-"));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  let release;
  let requested;
  const reading = new Promise((resolve) => { requested = resolve; });
  const client = { session: { messages: () => { requested(); return new Promise((resolve) => { release = resolve; }); } } };
  const plugin = await EverosPlugin({ directory: home, client });
  const invoke = (name) => plugin["command.execute.before"]({ command: `everos:${name}`, sessionID: "racing", arguments: "" }, { parts: [] });
  try {
    await assert.rejects(invoke("off"), /off/);
    const enabling = assert.rejects(invoke("on"), /cancelled/);
    await reading;
    await assert.rejects(invoke("off"), /already off/);
    release({ data: [] });
    await enabling;
    assert.equal(readStateDetail(loadConfig().dataDir, "racing").state.upload, false);
    client.session.messages = async () => ({ error: { message: "unavailable" } });
    await assert.rejects(invoke("sync"), /could not read complete session history/);
    assert.equal(readStateDetail(loadConfig().dataDir, "racing").state.upload, false);
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
