import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { tempDir } from "./helpers/run-hook.js";
import { transcript } from "./helpers/sync-transcript.js";
import { createClient } from "../hooks/scripts/lib/everos.js";
import { ensureSession, sessionProject, writeTurn, seal } from "../hooks/scripts/lib/session.js";
import { recall } from "../hooks/scripts/lib/recall.js";
import { reportActivity, endActivity } from "../hooks/scripts/lib/activity.js";
import { sessionNotice } from "../hooks/scripts/lib/notice.js";
import { readTurn, toEverosMessages } from "../hooks/scripts/lib/transcript.js";
import { engineSessionIdFor, nextEngineSessionId, pruneState, readState, statePath, updateState } from "../hooks/scripts/lib/state.js";
import { AGENT_NAME } from "../hooks/scripts/lib/constants.js";

async function setup(t, purged = []) {
  const dir = tempDir();
  const engine = await startFakeEngine({ transport: "fetch", purged, projects: [{ id: "P", name: "Project", access: "member" }] });
  t.after(() => engine.close());
  const config = { url: engine.url, key: KEY, subject: "alice", dataDir: path.join(dir, "data"), fetchImpl: engine.fetchImpl, recallTimeoutMs: 5000 };
  const options = { hostSessionId: "s1", dataDir: config.dataDir, cwd: dir, debug() {} };
  const history = transcript(dir);
  const client = createClient(config);
  const ask = (prompt) => recall({ session_id: "s1", cwd: dir, prompt, transcript_path: history.file }, { config, debug() {} });
  async function capture(id) {
    history.turn(id);
    return writeTurn(client, { ...options, messages: toEverosMessages(await readTurn(history.file, id), { userId: "alice", agentId: AGENT_NAME }) });
  }
  return { engine, config, options, client, history, ask, capture };
}

test("ordinary capture keeps the host session identity unchanged", async (t) => {
  const s = await setup(t);
  assert.equal(await s.capture("first"), 2);
  assert.equal(engineSessionIdFor(s.config.dataDir, "s1"), "s1");
  assert.equal(readState(s.config.dataDir, "s1").engineSessionId, undefined);
  assert.deepEqual([...s.engine.sessions.keys()], ["s1"]);
});

test("410 keeps live capture, recall, notice, activity and seal on the replacement but excludes manual backfill", async (t) => {
  const s = await setup(t, ["s1"]);
  updateState(s.config.dataDir, "s1", { destination: "project", boundProject: { id: "P", name: "Project" } });
  assert.equal(await s.capture("first"), 2);
  assert.deepEqual(s.engine.only("POST", "/api/v3/sessions").map(r => r.body.id), ["s1", "s1-r2"]);
  assert.equal(readState(s.config.dataDir, "s1").engineSessionId, "s1-r2");
  await s.ask("Explain how the database stores these memories safely for our project");
  assert.equal(s.engine.only("POST", "/api/v3/memories/search").at(-1).body.caller_session_id, "s1-r2");
  const beforeReplay = s.engine.only("POST", "/api/v3/memories/add").length;
  assert.match((await s.ask("everos sync")).stop, /deleted.*select.*confirm/i);
  assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, beforeReplay);
  assert.ok(s.engine.only("POST", "/api/v3/memories/add").every(r => r.body.session_id === "s1-r2"));
  assert.equal(await sessionProject(s.client, s.options), "P");
  const notice = await sessionNotice({ session_id: "s1", cwd: s.options.cwd }, { config: s.config, debug() {} });
  assert.match(notice.context, /session id is s1-r2/);
  await reportActivity(s.client, { ...s.options, prompt: "work on the database", git: () => "" });
  assert.equal(readState(s.config.dataDir, "s1").live.session, "s1-r2");
  assert.equal(await endActivity(s.client, s.options), true);
  assert.equal(await seal(s.client, s.options), true);
  assert.equal(s.engine.sessions.get("s1-r2").turns.length, 2);
});

test("a purged conversation without a verified target cannot rotate into personal memory", async (t) => {
  const s = await setup(t, ["s1"]);
  await assert.rejects(s.capture("unknown"), { status: 410 });
  assert.equal(s.engine.sessions.size, 0);
  assert.equal(readState(s.config.dataDir, "s1").autoPaused, true);
  await assert.rejects(s.capture("later"), { status: 403 });
  assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, 0);
});

test("an old unverified personal guess with no server session stays paused on upgrade", async (t) => {
  const s = await setup(t);
  updateState(s.config.dataDir, "s1", { initialProject: null });
  await assert.rejects(s.capture("unknown"), { status: 403 });
  assert.equal(s.engine.sessions.size, 0);
});

test("lost local state probes the same id; purging the cached replacement advances to r3", async (t) => {
  const s = await setup(t);
  await s.capture("initial");
  s.engine.sessions.delete("s1");
  s.engine.purged.add("s1");
  await s.capture("first");
  fs.unlinkSync(statePath(s.config.dataDir, "s1"));
  assert.equal(await ensureSession(s.client, s.options), "s1-r2");
  assert.deepEqual([...s.engine.sessions.keys()], ["s1-r2"]);
  s.engine.sessions.delete("s1-r2");
  s.engine.purged.add("s1-r2");
  assert.equal(await ensureSession(s.client, s.options), "s1-r3");
  assert.equal(readState(s.config.dataDir, "s1").engineSessionId, "s1-r3");
});

test("ordinary 409 preserves the old identity and bound-project conflict policy", async (t) => {
  const s = await setup(t);
  await s.client.openSession({ id: "s1" }); // different agent
  assert.equal(await ensureSession(s.client, s.options), "s1");
  assert.equal(await sessionProject(s.client, s.options), null);
  assert.equal(await s.capture("first"), 2);
  assert.equal(readState(s.config.dataDir, "s1").engineSessionId, undefined);
  updateState(s.config.dataDir, "s1", { destination: "project", boundProject: { id: "P", name: "Project" } });
  await assert.rejects(ensureSession(s.client, s.options), { status: 409 });
  assert.ok(s.engine.only("POST", "/api/v3/sessions").every(r => r.body.id === "s1"));
});

test("conflicting replacement does not change the target of tools or future messages", async (t) => {
  const s = await setup(t);
  await s.capture("initial");
  s.engine.sessions.delete("s1");
  s.engine.purged.add("s1");
  await s.client.openSession({ id: "s1-r2", project_id: "P" });
  await assert.rejects(ensureSession(s.client, s.options), { code: "DESTINATION_CHANGED" });
  const state = readState(s.config.dataDir, "s1");
  assert.equal(state.project, null);
  assert.equal(state.autoPaused, true);
  assert.equal(state.engineSessionId, undefined);
  assert.equal(s.engine.sessions.get("s1-r2").turns.length, 0);
});

test("a replacement's 409 does not probe another identity; repeated tombstones stop after 16 probes", async (t) => {
  const s = await setup(t, ["s1"]);
  await s.client.openSession({ id: "s1-r2" });
  assert.equal(await ensureSession(s.client, s.options), "s1-r2");
  assert.equal(readState(s.config.dataDir, "s1").engineSessionId, "s1-r2");
  for (let n = 2; n <= 18; n += 1) s.engine.purged.add(`s1-r${n}`);
  const before = s.engine.requests.length;
  await assert.rejects(ensureSession(s.client, s.options), { status: 410 });
  // A recording preflight POST verifies the original checkout independently.
  const probes = s.engine.requests.slice(before).filter(r => r.method === "POST" && r.path === "/api/v3/sessions");
  assert.equal(probes.length, 17);
});

test("replacement state is validated, never pruned, and suffixes fit the id limit", () => {
  const dir = tempDir();
  for (const id of ["s1", "a".repeat(64), "bad/id"]) {
    for (const n of [2, 3, 17, 100]) assert.match(nextEngineSessionId(id, n), /^[A-Za-z0-9_-]{1,64}$/);
  }
  assert.equal(nextEngineSessionId("s1", 2), "s1-r2");
  for (const invalid of ["", "../bad", "a".repeat(65), 17]) {
    updateState(dir, "s1", { engineSessionId: invalid });
    assert.equal(engineSessionIdFor(dir, "s1"), "s1");
  }
  updateState(dir, "s1", { engineSessionId: "s1-r2" });
  fs.utimesSync(statePath(dir, "s1"), new Date(0), new Date(0));
  assert.equal(pruneState(dir), 0);
  assert.equal(engineSessionIdFor(dir, "s1"), "s1-r2");
});


test("a valid cached id with a large numeric suffix is still usable", async (t) => {
  const s = await setup(t);
  const id = `cached-r${"9".repeat(50)}`;
  updateState(s.config.dataDir, "s1", { engineSessionId: id });
  assert.equal(await ensureSession(s.client, s.options), id);
  assert.equal(s.engine.only("POST", "/api/v3/sessions").at(-1).body.id, id);
});
