import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { legacyAliases, readLegacyAliases } from "../hooks/scripts/lib/history-ids.js";
import { replaceHostBranch, readAllMessages, clearSessionHistory } from "../hooks/scripts/lib/transcript.js";
import { loadConfig } from "../hooks/scripts/lib/config.js";
import { updateState } from "../hooks/scripts/lib/state.js";

// Golden IDs produced by the actual 77e7229e extension, not the current mapper.
// Reproduction: .work_context/plugins_command_parity/review/hermes_pi_dsh/pi_upgrade_ids.mjs
const sid = "pi-upgrade-review";
const raw = [
  { role: "user", content: "Public historical user", timestamp: 1797000000000 },
  { role: "assistant", content: "Public historical answer", timestamp: 1797000000001 },
];
const entries = raw.map((message, i) => ({ type: "message", id: `native-entry-${i}`, timestamp: new Date(message.timestamp).toISOString(), message }));
const remote = raw.map((message, i) => ({
  seq: i + 1, message_id: `${sid}:1797000000000:7fe81a209e18b1c6ac554d259556fc4e:${i}`,
  timestamp: message.timestamp, role: message.role, sender_id: i ? "pi" : "user", content: message.content,
}));

test("Pi baseline IDs and upload timestamps survive native-history sync", async () => {
  const originals = remote.map((row) => ({ ...row, timestamp: row.timestamp + 10, content: "[REDACTED]" }));
  const aliases = legacyAliases(sid, entries, originals);
  try {
    replaceHostBranch(sid, entries, aliases);
    const messages = await readAllMessages(sid);
    assert.deepEqual(messages.map((row) => row.message_id), remote.map((row) => row.message_id));
    assert.deepEqual(messages.map((row) => row.timestamp), originals.map((row) => row.timestamp));
    assert.deepEqual(messages.map((row) => row.content), raw.map((row) => row.content));
    replaceHostBranch(sid, entries, legacyAliases(sid, entries, originals));
    assert.deepEqual(await readAllMessages(sid), messages, "restart/retry must preserve the original upload identity");
  } finally { clearSessionHistory(sid); }
});

test("Pi legacy matching requires the full original run and rejects ambiguous identity", () => {
  const changed = structuredClone(entries);
  changed[1].message.usage = { input: 12 };
  assert.throws(() => legacyAliases(sid, changed, remote), /cannot be matched/);
  assert.throws(() => legacyAliases(sid, [...entries, ...entries.map((e) => ({ ...e, id: e.id + "-again" }))], remote), /more than one/);
  assert.throws(() => legacyAliases(sid, entries, [{ ...remote[0], message_id: remote[0].message_id.replace(/:0$/, ":9") }]), /identity is invalid/);
  const identical = { content: "same", role: "user", timestamp: 1797000000000 };
  const signature = crypto.createHash("sha256").update(JSON.stringify([identical, identical])).digest("hex").slice(0, 32);
  const overlapping = Array.from({ length: 3 }, (_, i) => ({ type: "message", id: `overlap-${i}`, message: identical }));
  assert.throws(() => legacyAliases(sid, overlapping, [{ ...remote[0], message_id: `${sid}:1797000000000:${signature}:0` }]), /more than one/);
});

test("Pi baseline run identity includes system, tools and multiple steered user messages", async () => {
  const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/legacy-complex-run.json", import.meta.url), "utf8"));
  assert.equal(fixture.baseline, "77e7229e");
  const branch = fixture.raw.map((message, i) => ({ type: "message", id: `complex-${i}`, message }));
  try {
    replaceHostBranch(fixture.sid, branch, legacyAliases(fixture.sid, branch, fixture.remote));
    assert.deepEqual(await readAllMessages(fixture.sid), fixture.remote.map(({ seq, ...row }) => row));
  } finally { clearSessionHistory(fixture.sid); }
});

test("Pi explicit sync reads all original-message pages while off and cancels on a newer off", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-legacy-pages-"));
  const saved = { HOME: process.env.HOME, EVEROS_URL: process.env.EVEROS_URL, EVEROS_KEY: process.env.EVEROS_KEY };
  Object.assign(process.env, { HOME: home, EVEROS_URL: "http://pi-history.test", EVEROS_KEY: "evk_history_test" });
  const calls = [];
  const page = Array.from({ length: 1000 }, (_, i) => ({ seq: i + 1, message_id: `already-native-${i}`, timestamp: 1797000000000 + i }));
  try {
    const config = loadConfig();
    updateState(config.dataDir, sid, { upload: false, privacyGen: 1 });
    config.fetchImpl = async (url) => {
      calls.push(url);
      const from = new URL(url).searchParams.get("from");
      return Response.json({ data: { session_id: sid, turns: from === "1" ? page : remote.map((row, i) => ({ ...row, seq: 1001 + i })) } });
    };
    const aliases = await readLegacyAliases(config, sid, entries);
    assert.equal(aliases.size, 2);
    assert.deepEqual(calls.map((url) => new URL(url).searchParams.get("from")), ["1", "1001"]);
    calls.length = 0;
    config.fetchImpl = async (url) => {
      calls.push(url);
      updateState(config.dataDir, sid, { upload: false, privacyGen: 2 });
      return Response.json({ data: { session_id: sid, turns: page } });
    };
    await assert.rejects(readLegacyAliases(config, sid, entries), /cancelled.*privacy/);
    assert.equal(calls.length, 1, "new off must prevent page two and the subsequent sync upload");
    config.fetchImpl = async () => Response.json({ data: { session_id: sid, turns: [{ seq: 0 }] } });
    await assert.rejects(readLegacyAliases(config, sid, entries), /invalid.*position/);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  }
});
