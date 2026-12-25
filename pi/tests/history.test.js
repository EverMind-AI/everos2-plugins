import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import extension from "../index.js";
import { clearSessionHistory, replaceHostBranch, scanCompactions } from "../hooks/scripts/lib/transcript.js";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";

test("Pi explicit sync includes the persisted off period and keeps IDs across restart", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-pi-branch-"));
  const engine = await startFakeEngine();
  const saved = { HOME: process.env.HOME, EVEROS_URL: process.env.EVEROS_URL, EVEROS_KEY: process.env.EVEROS_KEY };
  Object.assign(process.env, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const branch = [];
  const ctx = { cwd: home, ui: { notify() {} }, sessionManager: { getSessionId: () => "pi-branch", getBranch: () => branch } };
  let handlers, commands;
  const load = () => {
    handlers = new Map(); commands = new Map();
    extension({ on: (name, fn) => handlers.set(name, fn), registerCommand: (name, value) => commands.set(name, value), registerTool() {} });
  };
  const add = (role, content) => {
    const message = { role, content, timestamp: 1797000000000 + branch.length };
    branch.push({ type: "message", id: `entry-${branch.length}`, timestamp: new Date(message.timestamp).toISOString(), message });
    return message;
  };
  const round = async (text) => {
    await handlers.get("before_agent_start")({ prompt: text }, ctx);
    const raw = [add("user", text), add("assistant", `Answer: ${text}`)];
    await handlers.get("agent_end")({ messages: raw }, ctx);
  };
  const command = (name) => commands.get("everos").handler(name, ctx);
  try {
    load();
    await round("visible first");
    await command("off");
    await round("PRIVATE_OFF_PERIOD");
    await command("on");
    await round("visible after on");
    const automatic = engine.only("POST", "/api/v3/memories/add").flatMap((r) => r.body.messages);
    assert.equal(automatic.length, 4);
    assert.ok(!JSON.stringify(automatic).includes("PRIVATE_OFF_PERIOD"));
    assert.match(await command("sync"), /synced 6 of 6 local messages/);
    const synced = engine.only("POST", "/api/v3/memories/add").at(-1).body.messages;
    assert.equal(synced.length, 6);
    assert.ok(JSON.stringify(synced).includes("PRIVATE_OFF_PERIOD"));
    assert.deepEqual(automatic.map((m) => m.message_id), synced.filter((m) => !m.content.includes("PRIVATE_OFF_PERIOD")).map((m) => m.message_id));
    clearSessionHistory("pi-branch"); load();
    assert.match(await command("sync"), /synced 6 of 6 local messages/);
    assert.deepEqual(engine.only("POST", "/api/v3/memories/add").at(-1).body.messages, synced);
    const compaction = { type: "compaction", id: "native-summary", timestamp: new Date(1797000000010).toISOString(), summary: "Summary" };
    branch.push(compaction);
    await handlers.get("session_compact")({ compactionEntry: compaction }, ctx);
    const before = (await scanCompactions("pi-branch")).compactions;
    await command("sync");
    assert.deepEqual((await scanCompactions("pi-branch")).compactions, before);
    delete ctx.sessionManager.getBranch;
    assert.match(await command("sync"), /history.*unavailable/i);
  } finally {
    clearSessionHistory("pi-branch");
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Pi persisted history is complete beyond the live cache capacity", async () => {
  const entries = Array.from({ length: 1202 }, (_, i) => ({
    id: `native-${i}`, type: "message", timestamp: new Date(1797000000000 + i).toISOString(),
    message: { role: i % 2 ? "assistant" : "user", content: `message ${i}`, timestamp: 1797000000000 + i },
  }));
  try {
    replaceHostBranch("long-pi-branch", entries);
    const scan = await scanCompactions("long-pi-branch");
    assert.equal(scan.turnOrder.length, 601);
    assert.equal(scan.lastEntryIndex, 1201);
    assert.throws(() => replaceHostBranch("long-pi-branch", [{ type: "message", message: { role: "user", content: "bad" } }]), /identity or timestamp/);
    assert.equal((await scanCompactions("long-pi-branch")).lastEntryIndex, 1201);
  } finally { clearSessionHistory("long-pi-branch"); }
});
