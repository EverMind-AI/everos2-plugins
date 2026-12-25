import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { tempDir } from "./helpers/run-hook.js";
import { transcript } from "./helpers/sync-transcript.js";
import { assignSessionProject } from "../hooks/scripts/lib/session-project.js";
import { parseCommand } from "../hooks/scripts/lib/commands.js";
import { recall } from "../hooks/scripts/lib/recall.js";
import { sessionNotice } from "../hooks/scripts/lib/notice.js";
import { createClient } from "../hooks/scripts/lib/everos.js";
import { readAllMessages, readTurn, toEverosMessages } from "../hooks/scripts/lib/transcript.js";
import { sessionProject, writeTurn } from "../hooks/scripts/lib/session.js";
import { pruneState, readState, statePath, updateState } from "../hooks/scripts/lib/state.js";
import { AGENT_NAME, COMMAND_PREFIX, COMMAND_DEADLINE_MS, RECALL_DEADLINE_MS, SYNC_DEADLINE_MS } from "../hooks/scripts/lib/constants.js";

const projects = [
  { id: "A", name: "Project A", access: "member" },
  { id: "B", name: "Project B", access: "admin" },
  { id: "V", name: "Read Only", access: "viewer" },
  { id: "D1", name: "Duplicate", access: "member" },
  { id: "D2", name: "duplicate", access: "member" },
];

async function setup(t, options = {}) {
  const dir = tempDir();
  const engine = await startFakeEngine({ transport: "fetch", projects, ...options });
  t.after(() => engine.close());
  const config = { url: engine.url, key: KEY, subject: "alice", dataDir: path.join(dir, "state-data"), fetchImpl: engine.fetchImpl };
  const ctx = { config, debug() {} };
  const base = { session_id: "sync-session", cwd: dir };
  const history = transcript(dir);
  const ask = (prompt, extra = {}) => recall({ ...base, prompt, ...extra }, ctx);
  const state = () => readState(config.dataDir, base.session_id);
  const patch = (value) => updateState(config.dataDir, base.session_id, value);
  const client = createClient(config);
  const sessionOptions = { hostSessionId: base.session_id, dataDir: config.dataDir, cwd: dir, debug() {} };
  async function capture(turn) {
    const messages = toEverosMessages(await readTurn(history.file, turn), { userId: "alice", agentId: AGENT_NAME });
    return writeTurn(client, { ...sessionOptions, messages });
  }
  const assign = (projectId, options = {}) => assignSessionProject({ ...sessionOptions, config, projectId, ...options });
  return { engine, config, ctx, base, history, ask, state, patch, client, capture, sessionOptions, assign };
}

test("sync parses all spellings, trims optional quotes, and leaves ordinary prompts alone", () => {
  for (const prefix of [
    "/everos:sync", "$everos:sync", "everos sync",
    "[$everos:sync](/Users/alice/.codex/plugins/cache/everos2/everos/2.0.0/skills/sync/SKILL.md)",
    "[$everos:sync?label=Everos%3A+Sync](/Users/alice/.codex/plugins/cache/everos2/everos/2.0.0/skills/sync/SKILL.md)",
  ]) {
    assert.deepEqual(parseCommand(` ${prefix} `), { name: "sync" });
    for (const arg of ['" Project B "', "' Project B '", "Project B"]) {
      assert.deepEqual(parseCommand(` ${prefix} ${arg} `), { name: "sync", project: "Project B" });
    }
  }
  for (const value of ["everos syncing", "/everos:syncing", "please everos sync", "explain /everos:sync", "[$everos:syncing](/tmp/SKILL.md)"]) assert.equal(parseCommand(value), null);
});

test("on never backfills two off turns; explicit sync sends them and repeated sync deduplicates", async (t) => {
  const s = await setup(t);
  s.history.turn("before");
  await s.capture("before");
  await s.ask(`${COMMAND_PREFIX}off`);
  s.history.turn("private-1");
  s.history.turn("private-2");
  const prior = structuredClone(s.engine.sessions.get(s.base.session_id).turns);
  const calls = s.engine.requests.length;
  await s.ask(`${COMMAND_PREFIX}on`, { transcript_path: s.history.file });
  assert.equal(s.engine.requests.length, calls, "on reads no history and sends nothing");
  assert.deepEqual(s.engine.sessions.get(s.base.session_id).turns, prior);
  s.history.turn("after");
  await s.capture("after");
  assert.deepEqual(s.engine.sessions.get(s.base.session_id).turns.map((m) => m.content), ["question before", "answer before", "question after", "answer after"]);
  await s.ask(`${COMMAND_PREFIX}off`);
  for (const [i, text] of [
    "/everos:off", "$everos:status", "everos on", `${COMMAND_PREFIX}sync`,
    "[$everos:off](/Users/alice/skills/off/SKILL.md)",
  ].entries()) s.history.append(`control-${i}`, "user", text);
  const result = await s.ask(`${COMMAND_PREFIX}sync`); // cached path from on
  assert.match(result.stop, /synced 8 of 8.*personal memory/);
  assert.equal(s.state().upload, true);
  assert.equal(s.state().wrote, true);
  const messages = s.engine.sessions.get(s.base.session_id).turns;
  assert.equal(messages.length, 8);
  assert.deepEqual(new Set(messages.map((m) => m.content)), new Set(["before", "private-1", "private-2", "after"].flatMap((id) => [`question ${id}`, `answer ${id}`])));
  const snapshot = structuredClone(messages);
  await s.ask("everos sync");
  assert.deepEqual(s.engine.sessions.get(s.base.session_id).turns, snapshot);
});

test("legacy sync with a project only offers choices and leaves recording off", async (t) => {
  const s = await setup(t);
  s.history.turn("old");
  s.patch({ upload: false });
  const before = s.state();
  const result = await s.ask('everos sync "Project B"');
  assert.match(result.stop, /Assign this conversation to Project B from now on/);
  assert.match(result.stop, /Import history into Project B/);
  assert.match(result.stop, /Cancel/);
  for (const arg of ['""', "P --personal", "P\nmore"]) assert.ok(parseCommand("everos sync " + arg).error);
  assert.deepEqual(s.state(), before);
  assert.equal(s.engine.requests.length, 0);
});

test("explicit assignment leaves recording off, imports nothing and survives a new directory", async (t) => {
  const checkout = fs.realpathSync(tempDir());
  const s = await setup(t, { anchors: { ["path=" + checkout]: "A" } });
  s.history.turn("old");
  s.patch({ upload: false });
  const result = await s.assign("B", { transcriptPath: s.history.file });
  assert.equal(result.status, "assigned");
  const expected = { id: "B", name: "Project B" };
  assert.deepEqual(s.state().boundProject, expected);
  assert.deepEqual(s.state().project, expected);
  assert.equal(s.state().upload, false);
  assert.equal(s.engine.sessions.size, 0);
  assert.equal(s.state().privacyFloor.path, s.history.file);
  await s.ask("everos on");
  s.history.turn("next");
  s.sessionOptions.cwd = checkout;
  await s.capture("next");
  assert.equal(s.engine.sessions.get(s.base.session_id).project_id, "B");
  assert.equal(s.engine.sessions.get(s.base.session_id).turns.length, 2);
  assert.equal(await sessionProject(s.client, s.sessionOptions), "B");
  const notice = await sessionNotice({ ...s.base, cwd: checkout }, s.ctx);
  assert.equal(notice.on, true);
  assert.match(notice.context, /project_id="B"/);
  assert.doesNotMatch(notice.context, /project_id="(?:current|A)"/);
  assert.match(notice.context, /memory_search\(query=\.\.\., track="chat"\) without project_id/);
  assert.match(notice.context, /track="work", top_k=5/);
  assert.match((await s.ask("everos status")).stop, /collaborative memory in “Project B”/);
  assert.ok(s.engine.only("POST", "/api/v3/sessions").every((r) => r.body.project_id === "B" && !("anchors" in r.body)));
  const opens = s.engine.only("POST", "/api/v3/sessions").length;
  s.history.turn("missing");
  const same = await s.assign("B");
  assert.equal(same.status, "already_assigned");
  assert.equal(s.engine.only("POST", "/api/v3/sessions").length, opens);
  assert.equal(s.engine.sessions.get(s.base.session_id).turns.length, 2);
});

for (const from of ["A", null]) {
  test(`conflict ${from ?? "personal"} -> B preserves the original and offers a new conversation`, async (t) => {
    const s = await setup(t);
    await s.client.openSession({ id: s.base.session_id, agent: { name: AGENT_NAME }, ...(from ? { project_id: from } : {}) });
    s.patch({ upload: false, project: from ? { id: from, name: "Project A" } : null, ...(from ? { boundProject: { id: from, name: "Project A" } } : {}) });
    s.history.turn("local");
    s.patch({ transcriptPath: s.history.file });
    const before = s.state();
    const engineBefore = structuredClone(s.engine.sessions.get(s.base.session_id));
    const count = s.engine.requests.length;
    const result = await s.assign("B");
    assert.equal(result.status, "start_new_session");
    assert.match(result.message, /new conversation/);
    assert.doesNotMatch(result.message, /forget|delete/i);
    assert.deepEqual(s.state(), before);
    assert.deepEqual(s.engine.sessions.get(s.base.session_id), engineBefore);
    assert.ok(s.engine.requests.slice(count).every((r) => r.method === "GET"));
  });
}

test("purging A cannot move its earlier turns into B", async (t) => {
  const s = await setup(t);
  assert.equal((await s.assign("A")).status, "assigned");
  s.history.turn("old");
  await s.capture("old");
  const purged = await s.engine.fetchImpl(`${s.engine.url}/api/v3/purge`, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ id: s.base.session_id }) });
  assert.equal(purged.status, 200);
  assert.equal((await s.assign("B")).status, "start_new_session");
  assert.equal(s.state().boundProject.id, "A");
  assert.equal(s.engine.sessions.size, 0);
});

test("project assignment requires a verified ID, write permission and an unbound checkout", async (t) => {
  const checkout = fs.realpathSync(tempDir());
  const s = await setup(t, { anchors: { ["path=" + checkout]: "A" } });
  const before = s.state();
  for (const arg of ["missing", "V", "duplicate"]) assert.equal((await s.assign(arg)).status, "not_writable");
  assert.equal((await s.assign("B", { cwd: checkout })).status, "start_new_session");
  assert.equal((await s.assign("B", { hostSessionId: "" })).status, "unverified");
  assert.equal((await s.assign("B", { cwd: undefined })).status, "unverified");
  assert.deepEqual(s.state(), before);
  assert.equal((await s.assign("D2")).status, "assigned");
  assert.equal(s.state().boundProject.id, "D2");
  assert.equal(s.state().privacyFloor, undefined);
  assert.equal(s.state().protectHistory, true);
  assert.equal(s.state().privacyGen, 1);
  assert.equal(s.engine.sessions.size, 0);
});

test("excluded, paused, pending or revoked checkouts do not leak into another project", async (t) => {
  const restricted = await setup(t, { assistantScope: { outside_projects: true, project_modes: { B: "off" } } });
  assert.equal((await restricted.assign("B")).status, "not_writable");
  for (const marker of [{ awaitingProject: true }, { personalCheck: "blocked" }, { autoPaused: true }]) {
    const s = await setup(t);
    s.patch({ initialProject: null, ...marker });
    const before = s.state();
    assert.equal((await s.assign("B")).ok, false);
    assert.deepEqual(s.state(), before);
  }
});

test("disconnection and non-404 session errors leave state untouched", async (t) => {
  const s = await setup(t);
  s.patch({ upload: false });
  const before = s.state();
  s.config.key = "";
  assert.match((await s.ask("everos sync B")).stop, /not connected/);
  assert.deepEqual(s.state(), before);
  s.config.key = KEY;
  for (const status of [401, 403, 500]) {
    s.config.fetchImpl = (url, init) => url.includes("/sessions/")
      ? Promise.resolve(new Response(JSON.stringify({ error: { code: "unavailable", message: "no access" } }), { status }))
      : s.engine.fetchImpl(url, init);
    assert.equal((await s.assign("B")).status, "unverified");
    assert.deepEqual(s.state(), before);
  }
  s.config.fetchImpl = (url, init) => url.includes("/sessions/") ? Promise.reject(new Error("offline")) : s.engine.fetchImpl(url, init);
  assert.equal((await s.assign("B")).status, "unverified");
  assert.deepEqual(s.state(), before);
  assert.equal(s.engine.only("POST", "/api/v3/sessions").length, 0);
  assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, 0);
});

test("empty history supports legacy no-target sync; a project menu never opens the target", async (t) => {
  const s = await setup(t);
  s.patch({ upload: false });
  assert.match((await s.ask("everos sync")).stop, /no local messages to sync yet/);
  assert.equal(s.state().upload, true);
  assert.equal(s.engine.requests.length, 0);
  assert.match((await s.ask("everos sync B", { transcript_path: `${s.history.file}.missing` })).stop, /Choose one action/);
  assert.equal(s.engine.sessions.size, 0);
  assert.equal(s.state().wrote, false);
});

test("sync batches 1002 messages as 500/500/2 and retries a partial failure idempotently", async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 501; i++) s.history.turn(`t-${i}`);
  let adds = 0;
  s.engine.setFailAdd(() => ++adds === 2 ? "fail" : null);
  const partial = await s.ask("everos sync", { transcript_path: s.history.file });
  assert.match(partial.stop, /synced 500 of 1002.*retry/);
  assert.equal(s.state().wrote, true);
  assert.equal(s.engine.sessions.get(s.base.session_id).turns.length, 500);
  s.engine.setFailAdd(null);
  assert.match((await s.ask("everos sync")).stop, /synced 1002 of 1002/);
  const batches = s.engine.only("POST", "/api/v3/memories/add").slice(-3);
  assert.deepEqual(batches.map((r) => r.body.messages.length), [500, 500, 2]);
  assert.ok(batches.every((r) => r.body.end_of_session === false));
  assert.equal(s.engine.sessions.get(s.base.session_id).turns.length, 1002);
});

test("full-history conversion preserves capture ids, turn order and prompts with a missing-cache fallback", async (t) => {
  const s = await setup(t);
  s.history.turn("old");
  s.history.append("new", "user", "host scaffolding", "noise");
  s.history.turn("new");
  fs.appendFileSync(s.history.file, '{"partial":');
  const opts = { userId: "alice", agentId: AGENT_NAME, prompts: { new: "question new" } };
  const all = await readAllMessages(s.history.file, opts);
  const expected = ["old", "new"].flatMap((id) => [`question ${id}`, `answer ${id}`]);
  if (AGENT_NAME === "codex") assert.deepEqual(all.map((m) => m.content), expected);
  else assert.deepEqual(all.map((m) => m.content), [...expected.slice(0, 2), "host scaffolding", ...expected.slice(2)]);
  const turn = toEverosMessages(await readTurn(s.history.file, "old"), opts);
  assert.deepEqual(all.slice(0, 2), turn);
  assert.deepEqual(await readAllMessages(undefined, opts), []);
});

test("bound project and transcript path survive reload and pruning; ordinary old state is pruned", () => {
  const dir = tempDir();
  const boundProject = { id: "B", name: "Project B" };
  updateState(dir, "bound", { boundProject, transcriptPath: "/tmp/history.jsonl" });
  updateState(dir, "off", { upload: false });
  updateState(dir, "old", {});
  const old = new Date(0);
  for (const id of ["bound", "off", "old"]) fs.utimesSync(statePath(dir, id), old, old);
  assert.equal(pruneState(dir, 1), 1);
  assert.deepEqual(readState(dir, "bound").boundProject, boundProject);
  assert.equal(readState(dir, "bound").transcriptPath, "/tmp/history.jsonl");
  assert.equal(readState(dir, "off").upload, false);
  assert.equal(fs.existsSync(statePath(dir, "old")), false);
});

test("sync, recall and commands have independent deadlines", () => {
  assert.equal(SYNC_DEADLINE_MS, 25000);
  assert.equal(RECALL_DEADLINE_MS, 15000);
  assert.equal(COMMAND_DEADLINE_MS, 5000);
});
