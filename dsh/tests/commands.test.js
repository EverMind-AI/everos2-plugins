import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as plugin from "../index.js";
import { loadConfig } from "../hooks/scripts/lib/config.js";
import { readStateDetail } from "../hooks/scripts/lib/state.js";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";

test("DSH human commands address one session and sync complete host history after off/on", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "everos-dsh-commands-"));
  const engine = await startFakeEngine();
  const overrides = {
    PLUGIN_DATA: root,
    CLAUDE_PLUGIN_DATA: root,
    EVEROS_AUTH__CLIENT_CONFIG: path.join(root, "client.json"),
    EVEROS_PLUGIN_CONFIG: path.join(root, "plugin.json"),
    EVEROS_PLUGIN_MEMORY: "all",
    EVEROS_URL: engine.url,
    EVEROS_KEY: KEY,
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  const handlers = new Map();
  const commands = new Map();
  const histories = new Map();
  const reads = [];
  const ctx = {
    on: (name, fn) => handlers.set(name, fn),
    tools: { register() {} },
    commands: { register(def) { commands.set(def.name, def); } },
    sessionQuery: { async readSession(id) {
      reads.push(id);
      return { session: { id }, events: structuredClone(histories.get(id) ?? []) };
    } },
  };
  try {
    plugin.apply(ctx);
    assert.deepEqual([...commands.keys()].sort(), ["everos-confirm", "everos-handoff-new", "everos-off", "everos-on", "everos-personal", "everos-profile", "everos-status", "everos-sync", "everos-web"]);
    assert.ok(plugin.inject.includes("commands"));
    const agent = { sessionId: "dsh-native", cwd: root };
    const other = { sessionId: "dsh-other", cwd: root };
    const invoke = (name, rawInput = "", target = agent) => commands.get(`everos-${name}`).handler({
      agent: target, rawInput, attachments: [], signal: new AbortController().signal,
    });
    const event = (seq, role, text, id) => ({
      type: role === "user" ? "user/message" : "assistant/message", seq, time: 1797390000000 + seq,
      data: role === "user" ? { id, role, source: { kind: "human" }, content: [{ type: "text", text }] }
        : { message: { id, role, content: [{ type: "text", text }] } },
    });
    histories.set(agent.sessionId, [event(1, "user", "Before plugin installation", "u-before"), event(2, "assistant", "Original answer", "a-before")]);
    const off = await invoke("off");
    assert.match(off.text, /upload is off/);
    assert.equal(readStateDetail(loadConfig().dataDir, agent.sessionId).state.upload, false);
    assert.equal(readStateDetail(loadConfig().dataDir, other.sessionId).state.upload, true);
    histories.get(agent.sessionId).push(event(3, "user", "Private gap", "u-gap"), event(4, "assistant", "Private answer", "a-gap"));
    const on = await invoke("on");
    assert.match(on.text, /upload is on/);
    assert.equal(readStateDetail(loadConfig().dataDir, agent.sessionId).state.privacyFloor.entryIndex, 4);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0, "on must not backfill the gap");
    const status = await invoke("status");
    assert.match(status.text, /upload is on/);
    const sync = await invoke("sync");
    assert.match(sync.text, /synced 4 of 4 local messages/);
    const first = engine.only("POST", "/api/v3/memories/add").at(-1).body.messages;
    assert.deepEqual(first.map((m) => m.content), ["Before plugin installation", "Original answer", "Private gap", "Private answer"]);
    await invoke("sync");
    const retried = engine.only("POST", "/api/v3/memories/add").at(-1).body.messages;
    assert.deepEqual(retried, first, "history replay must reuse message IDs and timestamps");
    assert.ok(reads.every((id) => id === agent.sessionId));
    const personal = await invoke("personal", "", other);
    assert.match(personal.text, /personal-only/);
    assert.equal(readStateDetail(loadConfig().dataDir, other.sessionId).state.destination, "personal");
    assert.match((await invoke("off", "unexpected")).text, /does not accept arguments/);
    assert.equal(readStateDetail(loadConfig().dataDir, agent.sessionId).state.upload, true);
    ctx.sessionQuery.readSession = async () => { throw new Error("host history unavailable"); };
    await invoke("off");
    const brokenOn = await invoke("on");
    assert.equal(brokenOn.kind, "error");
    assert.equal(readStateDetail(loadConfig().dataDir, agent.sessionId).state.upload, false);
    const brokenSync = await invoke("sync");
    assert.equal(brokenSync.kind, "error");
    assert.doesNotMatch(brokenSync.text, /synced \d/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await engine.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DSH resumed history uses durable positions after 1,000 events and respects off during sync", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "everos-dsh-resumed-"));
  const engine = await startFakeEngine();
  const overrides = { PLUGIN_DATA: root, CLAUDE_PLUGIN_DATA: root, EVEROS_AUTH__CLIENT_CONFIG: path.join(root, "client.json"), EVEROS_PLUGIN_CONFIG: path.join(root, "plugin.json"), EVEROS_PLUGIN_MEMORY: "all", EVEROS_URL: engine.url, EVEROS_KEY: KEY };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  const handlers = new Map(); const commands = new Map();
  const session = { id: "resumed-dsh", meta: { cwd: root } };
  const agent = { sessionId: session.id, session, cwd: root };
  const events = Array.from({ length: 1300 }, (_, seq) => ({ seq, type: "command/run", time: 1797390000000 + seq, data: { commandId: `cmd-${seq}`, name: "help" } }));
  const append = (role, text, id) => {
    const seq = events.length;
    const event = { seq, time: 1797390000000 + seq, type: `${role}/message`, data: role === "user" ? { id, role, source: { kind: "human" }, content: [{ type: "text", text }] } : { message: { id, role, content: [{ type: "text", text }] } } };
    events.push(event); return event;
  };
  const ctx = {
    on: (name, fn) => handlers.set(name, fn), tools: { register() {} },
    commands: {
      register(def) { commands.set(def.name, def); },
      async execute(target, line, attachments, signal) {
        const [, name, rawInput] = /^\/([^\s]+)([\s\S]*)$/.exec(line);
        return commands.get(name).handler({ agent: target, rawInput, attachments, signal });
      },
    },
    sessionQuery: { async readSession(id) { return { session: { id }, events: structuredClone(events) }; } },
  };
  const invoke = (name) => ctx.commands.execute(agent, `/everos-${name}`, [], new AbortController().signal);
  try {
    plugin.apply(ctx);
    await invoke("off");
    append("user", "private gap", "private-user"); append("assistant", "private response", "private-answer");
    await invoke("on");
    assert.equal(readStateDetail(loadConfig().dataDir, session.id).state.privacyFloor.entryIndex, 1301);
    // Simulate plugin reload; no in-memory history survives, only host history + persisted state.
    const { clearSessionEvents } = await import("../hooks/scripts/lib/transcript.js");
    clearSessionEvents(session.id);
    plugin.apply(ctx);
    handlers.get("agent/created")({ agent });
    const user = { id: "queued-new-user", role: "user", content: [{ type: "text", text: "new public turn" }] };
    await handlers.get("agent/pre-step")({ agent, messages: [user] }, async () => ({ kind: "enter", messages: [user] }));
    const u = append("user", "new public turn", "new-user"); const a = append("assistant", "new public answer", "new-answer");
    handlers.get("session/event")(session, u); handlers.get("session/event")(session, a);
    handlers.get("session/event")(session, { type: "turn/end", data: { turn: 1 } });
    await handlers.get("session/flush")(session);
    assert.deepEqual(engine.only("POST", "/api/v3/memories/add").flatMap((r) => r.body.messages.map((m) => m.content)), ["new public turn", "new public answer"]);
    const invalid = await handlers.get("agent/pre-step")({ agent, messages: [], signal: new AbortController().signal }, async () => ({ kind: "enter", messages: [{ content: "/everos:sync --invalid" }] }));
    assert.equal(invalid.kind, "reject", "legacy controls short-circuit without a model");
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 1, "invalid legacy arguments must not turn into a valid sync");
    engine.setFailAdd(() => "fail");
    const failed = await invoke("sync");
    assert.doesNotMatch(failed.text, /synced 4 of 4/);
    const attempted = engine.only("POST", "/api/v3/memories/add").at(-1).body.messages;
    engine.setFailAdd(null);
    assert.match((await invoke("sync")).text, /synced 4 of 4/);
    assert.deepEqual(engine.only("POST", "/api/v3/memories/add").at(-1).body.messages, attempted, "retry reuses the exact historical messages");
    const inFlight = { id: "queued-in-flight", role: "user", content: "message queued before privacy changed" };
    await handlers.get("agent/pre-step")({ agent }, async () => ({ kind: "enter", messages: [inFlight] }));
    await invoke("off"); await invoke("on");
    const beforeLateCapture = engine.only("POST", "/api/v3/memories/add").length;
    handlers.get("session/event")(session, append("user", inFlight.content, "durable-in-flight"));
    handlers.get("session/event")(session, append("assistant", "late response", "late-answer"));
    handlers.get("session/event")(session, { type: "turn/end", data: { turn: 2 } });
    await handlers.get("session/flush")(session);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, beforeLateCapture, "re-identifying a queued message must preserve its old privacy generation");
    let release; let entered;
    const waiting = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    ctx.sessionQuery.readSession = async (id) => { entered(); await gate; return { session: { id }, events: structuredClone(events) }; };
    const pending = invoke("sync");
    await waiting;
    await invoke("off");
    release();
    const cancelled = await pending;
    assert.equal(cancelled.kind, "error");
    assert.match(cancelled.text, /privacy settings changed/);
    assert.equal(readStateDetail(loadConfig().dataDir, session.id).state.upload, false);
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await engine.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DSH fallback positions do not reset when bounded history rolls and real compactions accept content blocks", async () => {
  const { pushSessionEventMessage, scanCompactions, recordCompaction, clearSessionEvents } = await import("../hooks/scripts/lib/transcript.js");
  const sid = "bounded-history-test";
  try {
    for (let i = 0; i < 1300; i += 1) pushSessionEventMessage(sid, { role: "user", id: `u${i}`, content: `message ${i}`, ts: 1797390000000 + i });
    assert.equal((await scanCompactions(sid)).lastEntryIndex, 1299);
    const cmp = recordCompaction(sid, { id: "real-compaction", summary: [{ type: "text", text: "host summary" }], ts: 1797390001300 });
    assert.equal(cmp.entryIndex, 1300);
    assert.equal(cmp.summary, "host summary");
    assert.equal((await scanCompactions(sid)).lastEntryIndex, 1300);
  } finally { clearSessionEvents(sid); }
});
