// Personal session creation and conflict recovery must never append to project sessions.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { setup, failSessionReads } from "./helpers/personal.js";
import { ensureSession, openSession, sessionProject, writeTurn } from "../hooks/scripts/lib/session.js";
import { statePath } from "../hooks/scripts/lib/state.js";
import { AGENT_NAME } from "../hooks/scripts/lib/constants.js";

const messages = [{ message_id: "user:one", sender_id: "alice", role: "user", content: "private question", timestamp: 1796600000000 }];
const opens = (s) => s.engine.only("POST", "/api/v3/sessions");
const adds = (s) => s.engine.only("POST", "/api/v3/memories/add");

test("auto session resolution stays unknown when a successful response omits project_id", async (t) => {
  const s = await setup(t);
  s.patch({ project: { id: "P", name: "Stale" } });
  s.config.fetchImpl = async (url, init) => url.endsWith("/sessions")
    ? new Response(JSON.stringify({ data: { id: "s1" } }), { status: 200 })
    : s.engine.fetchImpl(url, init);
  await assert.rejects(sessionProject(s.client(), s.sessionOptions), { status: 409, code: "DESTINATION_CHANGED" });
  assert.equal(s.state().initialProject, "P");
  assert.equal(s.state().autoPaused, true);
  assert.notEqual(s.state().autoConfirmed, true);
  await s.ask("What did we decide about the retry policy?");
  assert.equal(s.engine.only("POST", "/api/v3/memories/search").length, 0);
  assert.equal(s.engine.only("GET", "/api/v3/memories").length, 0);
  assert.equal(adds(s).length, 0);
  const { stop } = await s.ask("everos status");
  assert.match(stop, /Could not match this folder to a project/);
  assert.doesNotMatch(stop, /collaborative memory in|This folder is outside team projects|Stale/);
});

test("personal session opening ignores repo anchors, stale bindings and parent session hints", async (t) => {
  const s = await setup(t);
  s.patch({ destination: "personal", boundProject: { id: "P", name: "Project" }, project: { id: "P", name: "Project" } });
  await openSession(s.client(), { ...s.sessionOptions, parentSessionId: "project-parent" });
  assert.deepEqual(opens(s)[0].body, { id: "s1", agent: { name: AGENT_NAME }, anchors: [] });
  assert.equal(await ensureSession(s.client(), s.sessionOptions), "s1");
  assert.equal(await sessionProject(s.client(), s.sessionOptions), null);
  assert.equal(s.state().project, null);
  assert.equal(s.state().wrote, false);
  await assert.rejects(openSession(s.client(), { ...s.sessionOptions, projectId: "P" }), { status: 409 });
  assert.equal(adds(s).length, 0);
});

for (const replacement of [false, true]) {
  for (const binding of ["P", null, "network", "timeout", 403, 404, 410, 500, "malformed"]) {
    test(`personal ${replacement ? "410 replacement" : "host identity"} 409: ${binding ?? "confirmed personal"}`, async (t) => {
      const s = await setup(t, { purged: replacement ? ["s1"] : [] });
      const id = replacement ? "s1-r2" : "s1";
      await s.open(binding === "P" ? "P" : null, id, "other-agent");
      s.patch({ destination: "personal" });
      s.history.turn("local");
      const initial = structuredClone(s.engine.sessions.get(id));
      if (binding !== "P" && binding !== null) failSessionReads(s, binding);
      const action = () => writeTurn(s.client(), { ...s.sessionOptions, messages });
      if (binding === null) {
        assert.equal(await action(), 1);
        assert.equal(s.engine.sessions.get(id).turns[0].content, "private question");
        const beforeSync = adds(s).length;
        const sync = await s.ask("everos sync", { transcript_path: s.history.file });
        assert.match(sync.stop, replacement ? /deleted.*select.*confirm/ : /synced 2 of 2.*personal memory/);
        if (replacement) assert.equal(adds(s).length, beforeSync);
        assert.equal(s.state().engineSessionId, replacement ? id : undefined);
        assert.equal(s.state().wrote, true);
      } else {
        await assert.rejects(action());
        assert.equal(adds(s).length, 0, "capture must stop before any append");
        const result = await s.ask("everos sync", { transcript_path: s.history.file });
        assert.match(result.stop, /sync failed/);
        assert.equal(adds(s).length, 0, "sync must stop before any append");
        assert.deepEqual(s.engine.sessions.get(id), initial);
        assert.equal(s.state().wrote, false);
        assert.equal(s.state().engineSessionId, undefined, "a failed replacement probe must not be persisted");
      }
      assert.equal(s.state().destination, "personal");
      assert.ok(opens(s).slice(1).every((r) => r.body.anchors.length === 0 && !("project_id" in r.body) && !("parent_session_id" in r.body)));
      assert.ok(opens(s).slice(1).some((r) => r.body.id === id), "the conflicting open was actually exercised");
    });
  }
}

test("purging successive personal identities keeps r2 and r3 personal after reload", async (t) => {
  const s = await setup(t, { purged: ["s1"] });
  await s.ask("everos personal");
  assert.equal(await writeTurn(s.client(), { ...s.sessionOptions, messages }), 1);
  assert.equal(s.state().engineSessionId, "s1-r2");
  s.engine.sessions.delete("s1-r2");
  s.engine.purged.add("s1-r2");
  assert.equal(await ensureSession(s.client(), s.sessionOptions), "s1-r3");
  assert.equal(s.state().destination, "personal");
  assert.equal(s.engine.sessions.get("s1-r3").project_id, null);
  assert.ok(opens(s).every((r) => r.body.anchors.length === 0 && !("project_id" in r.body)));
});

test("a lock held before authorization stops capture before a replacement can be opened", async (t) => {
  const s = await setup(t, { purged: ["s1"] });
  s.patch({ destination: "personal" });
  const lock = statePath(s.config.dataDir, "s1") + ".lock";
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }), { flag: "wx" });
  try {
    await assert.rejects(writeTurn(s.client(), { ...s.sessionOptions, messages }), { status: 403, code: "AUTOMATIC_MEMORY_OFF" });
  } finally {
    fs.rmSync(lock, { force: true });
  }
  assert.equal(opens(s).length, 0);
  assert.equal(adds(s).length, 0);
  assert.equal(s.state().destination, "personal");
  assert.equal(s.state().engineSessionId, undefined);
});

test("a replacement identity must persist before capture can append", async (t) => {
  const s = await setup(t, { purged: ["s1"] });
  s.patch({ destination: "personal" });
  // Let the scope check and the 410 finish before blocking publication of r2.
  const lock = statePath(s.config.dataDir, "s1") + ".lock";
  s.config.fetchImpl = async (url, init) => {
    const response = await s.engine.fetchImpl(url, init);
    if (url.endsWith("/sessions") && response.status === 201) {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }), { flag: "wx" });
    }
    return response;
  };
  try {
    await assert.rejects(writeTurn(s.client(), { ...s.sessionOptions, messages }), /persist the replacement session identity/);
  } finally {
    fs.rmSync(lock, { force: true });
  }
  assert.deepEqual(opens(s).map(r => r.body.id), ["s1", "s1-r2"]);
  assert.equal(s.engine.sessions.get("s1-r2").turns.length, 0);
  assert.equal(adds(s).length, 0);
  assert.equal(s.state().destination, "personal");
  assert.equal(s.state().engineSessionId, undefined);
});

test("sync --personal detects an engine project created between verification and open", async (t) => {
  const s = await setup(t);
  const before = s.state();
  assert.equal(before.destination, "auto");
  s.history.turn("secret");
  s.config.fetchImpl = async (url, init) => {
    if (url.endsWith("/sessions") && init.method === "POST") {
      await s.engine.fetchImpl(url, { ...init, body: JSON.stringify({ id: "s1", agent: { name: AGENT_NAME }, project_id: "P" }) });
    }
    return s.engine.fetchImpl(url, init);
  };
  const result = await s.ask("everos sync --personal", { transcript_path: s.history.file });
  assert.match(result.stop, /sync failed/);
  assert.equal(s.engine.sessions.get("s1").project_id, "P");
  assert.deepEqual(s.engine.sessions.get("s1").turns, []);
  assert.equal(adds(s).length, 0);
  // No message reached the service. Roll back the temporary override and its intent.
  const after = s.state();
  assert.equal(after.destination, before.destination);
  assert.equal(after.upload, before.upload);
  assert.equal(after.syncIntent, undefined);
});

test("in-flight auto capture aborts before appending when personal mode activates mid-open", async (t) => {
  const s = await setup(t);
  let releaseOpen;
  let openEntered;
  const entered = new Promise((resolve) => { openEntered = resolve; });
  const gate = new Promise((resolve) => { releaseOpen = resolve; });
  const origFetch = s.engine.fetchImpl;
  s.config.fetchImpl = async (url, init) => {
    if (url.endsWith("/sessions") && init.method === "POST") {
      openEntered();
      await gate;
    }
    return origFetch(url, init);
  };
  const capturePromise = writeTurn(s.client(), { ...s.sessionOptions, messages });
  await entered;
  const activated = await s.ask("everos personal");
  assert.match(activated.stop, /personal mode is active/);
  assert.equal(s.state().destination, "personal");
  releaseOpen();
  await assert.rejects(capturePromise, { status: 409 });
  assert.equal(adds(s).length, 0, "in-flight auto capture must never append after personal activation");
  assert.equal(s.state().destination, "personal");
  assert.equal(Boolean(s.state().personalConfirmed), false);
  assert.equal(s.state().wrote, false);
});

test("delayed 404 personal activation during multi-batch auto sync re-probes and refuses, and mid-batch switch aborts", async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 251; i += 1) s.history.turn(String(i));
  let verifyEntered;
  let verifyRelease;
  let firstBatchEntered;
  let firstBatchRelease;
  const enteredVerify = new Promise((r) => { verifyEntered = r; });
  const gateVerify = new Promise((r) => { verifyRelease = r; });
  const enteredBatch = new Promise((r) => { firstBatchEntered = r; });
  const gateBatch = new Promise((r) => { firstBatchRelease = r; });
  const origFetch = s.engine.fetchImpl;
  let getCount = 0;
  let addCount = 0;
  s.config.fetchImpl = async (url, init) => {
    if (url.endsWith("/sessions/s1") && init.method === "GET") {
      getCount += 1;
      const res = await origFetch(url, init);
      if (getCount === 1) {
        verifyEntered();
        await gateVerify;
      }
      return res;
    }
    if (url.endsWith("/memories/add") && init.method === "POST") {
      addCount += 1;
      const res = await origFetch(url, init);
      if (addCount === 1) {
        firstBatchEntered();
        await gateBatch;
      }
      return res;
    }
    return origFetch(url, init);
  };
  const personalPromise = s.ask("everos personal");
  await enteredVerify;
  const syncPromise = s.ask("everos sync", { transcript_path: s.history.file });
  await enteredBatch;
  verifyRelease();
  const personalResult = await personalPromise;
  assert.match(personalResult.stop, /already bound to project P/);
  assert.equal(s.state().destination, "auto");
  // Even if state were manually flipped to personal between batches, batch 2 must abort fail-closed.
  s.patch({ destination: "personal", project: null, personalConfirmed: false });
  firstBatchRelease();
  const syncResult = await syncPromise;
  assert.match(syncResult.stop, /sync failed/);
  assert.equal(addCount, 1, "second batch must not upload to project P after personal switch");
  assert.equal(s.engine.sessions.get("s1").turns.length, 500);
});

test("cached SessionStart project + delayed 404 personal activation still blocks all sync batches to project P", async (t) => {
  const s = await setup(t);
  s.patch({ project: { id: "P", name: "Project" } });
  for (let i = 0; i < 251; i += 1) s.history.turn(String(i));
  let verifyEntered;
  let verifyRelease;
  let openDone;
  let openGateRelease;
  const enteredVerify = new Promise((r) => { verifyEntered = r; });
  const gateVerify = new Promise((r) => { verifyRelease = r; });
  const enteredOpen = new Promise((r) => { openDone = r; });
  const gateOpen = new Promise((r) => { openGateRelease = r; });
  const origFetch = s.engine.fetchImpl;
  const sessionReads = [];
  let addCount = 0;
  s.config.fetchImpl = async (url, init) => {
    if (url.endsWith("/sessions/s1") && init.method === "GET") {
      const res = await origFetch(url, init);
      sessionReads.push(res.status);
      if (sessionReads.length === 1) {
        verifyEntered();
        await gateVerify;
      }
      return res;
    }
    if (url.endsWith("/sessions") && init.method === "POST") {
      const res = await origFetch(url, init);
      openDone();
      await gateOpen;
      return res;
    }
    if (url.endsWith("/memories/add") && init.method === "POST") {
      addCount += 1;
      return origFetch(url, init);
    }
    return origFetch(url, init);
  };
  const personalPromise = s.ask("everos personal");
  await enteredVerify;
  const syncPromise = s.ask("everos sync", { transcript_path: s.history.file });
  await enteredOpen;
  verifyRelease();
  const personalResult = await personalPromise;
  openGateRelease();
  const syncResult = await syncPromise;
  assert.match(personalResult.stop, /personal mode is active/);
  assert.equal(s.state().destination, "personal");
  assert.deepEqual(sessionReads, [404, 200], "personal starts unbound (404) and the final probe detects project P (200)");
  assert.ok(
    s.engine.only("GET", "/api/v3/me").some((r) => (r.query.include ?? "").split(",").includes("session") && r.query.session_id === "s1"),
    "sync preflight probes session s1 via merged GET /me",
  );
  assert.equal(s.engine.sessions.get("s1").project_id, "P");
  assert.match(syncResult.stop, /sync failed/);
  assert.equal(addCount, 0, "no batch may upload to project P once personal mode activates");
  assert.equal(s.engine.sessions.get("s1").turns.length, 0);
});
