import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeEngine, KEY, deadUrl } from "../claude-code/tests/helpers/fake-engine.js";
import { runHookScript, sandbox } from "../claude-code/tests/helpers/run-hook.js";
import { transcript } from "../claude-code/tests/helpers/sync-transcript.js";
import { loadConfig } from "../claude-code/hooks/scripts/lib/config.js";
import { createClient } from "../claude-code/hooks/scripts/lib/everos.js";
import { recall } from "../claude-code/hooks/scripts/lib/recall.js";
import { captureTurn } from "../claude-code/hooks/scripts/lib/capture-turn.js";
import { recordLive } from "../claude-code/hooks/scripts/lib/recording.js";
import { sessionNotice } from "../claude-code/hooks/scripts/lib/notice.js";
import { ensureSessionDetail, sessionLocation, writeTurn } from "../claude-code/hooks/scripts/lib/session.js";
import { readState, statePath, updateState } from "../claude-code/hooks/scripts/lib/state.js";
import { identityResult } from "../adapters/services/results.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "claude-code", "tests", "fixtures", "transcript-basic.jsonl");

function makeReader(turnId) {
  const userMsg = {
    message_id: `u:${turnId}`,
    sender_id: "alice",
    role: "user",
    content: `question ${turnId}`,
    timestamp: 1796600000000,
  };
  const assistantMsg = {
    message_id: `a:${turnId}`,
    sender_id: "claude-code",
    role: "assistant",
    content: `answer ${turnId}`,
    timestamp: 1796600001000,
  };
  return {
    resolveTurn: async () => turnId,
    readTurn: async () => [userMsg, assistantMsg],
    scanCompactions: async () => ({
      lines: [
        { kind: "message", index: 0, turnId, line: userMsg },
        { kind: "message", index: 1, turnId, line: assistantMsg },
      ],
      compactions: [],
      turnLines: new Map([[turnId, [0, 1]]]),
    }),
    turnToTaggedMessages: () => [
      { turnId, compactionId: null, message: userMsg },
      { turnId, compactionId: null, message: assistantMsg },
    ],
  };
}

function countByRoute(requests) {
  const counts = {};
  for (const r of requests) {
    const k = `${r.method} ${r.path}`;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return counts;
}

test("steady-state project turn uses merged GET /me with exact query params and skips POST /sessions and GET /projects/{id}", async (t) => {
  const box = sandbox({ url: "http://127.0.0.1:1", key: KEY });
  const cwd = fs.realpathSync(box.home);
  const engine = await startFakeEngine({
    transport: "fetch",
    projects: [
      { id: "P", name: "Primary", access: "member" },
      { id: "Q", name: "Secondary", access: "member" },
      { id: "R", name: "Third", access: "member" },
    ],
    anchors: {
      ["path=" + cwd]: "P",
      "git_remote=example.invalid/org/q": "Q",
      "git_remote=example.invalid/org/r": "R",
    },
  });
  t.after(() => engine.close());
  const config = {
    ...loadConfig(box.env),
    url: engine.url,
    key: KEY,
    subject: "alice",
    dataDir: box.dataDir,
    consolidateAuto: false,
    fetchImpl: engine.fetchImpl,
  };
  const history = transcript(box.home);

  // Turn 1 establishes the session on the engine.
  history.turn("t1");
  await recall(
    { session_id: "proj-1", prompt_id: "t1", cwd, transcript_path: history.file, prompt: "How does our worker queue handle retries?" },
    { config, debug() {} },
  );
  const firstCommitted = await captureTurn(
    { id: "proj-1", turn: "t1", cwd, transcript: history.file, primary: true },
    { config, debug() {} },
    makeReader("t1"),
  );
  assert.equal(firstCommitted, 2);
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 1);
  assert.equal(engine.requests.filter((r) => r.path.startsWith("/api/v3/projects/")).length, 0);

  // Turn 2 steady state (split-counted):
  // - Recall: 1 GET /me (assistant_scope,session; no anchors needed in steady state) + 1 POST /memories/search
  engine.requests.length = 0;
  history.turn("t2");
  await recall(
    { session_id: "proj-1", prompt_id: "t2", cwd, transcript_path: history.file, prompt: "What changed in the latest queue retry tuning?" },
    { config, debug() {} },
  );
  const recallMe = engine.only("GET", "/api/v3/me");
  assert.deepEqual(countByRoute(engine.requests), {
    "GET /api/v3/me": 1,
    "POST /api/v3/memories/search": 1,
  });
  assert.equal(recallMe[0].query.include, "assistant_scope,session");
  assert.equal(recallMe[0].query.session_id, "proj-1");

  // - Stop (collab): 3 GET /me (beginLiveRead pre-read + ensureSessionDetail pre-send + reportActivity fresh check with anchors)
  //   + 1 POST /memories/add (with project_id) + 1 POST /collab/projects/P/activity; ZERO POST /sessions, ZERO GET /projects/*.
  engine.requests.length = 0;
  const secondCommitted = await captureTurn(
    { id: "proj-1", turn: "t2", cwd, transcript: history.file, primary: true },
    { config, debug() {} },
    makeReader("t2"),
  );
  assert.equal(secondCommitted, 2);
  assert.deepEqual(countByRoute(engine.requests), {
    "GET /api/v3/me": 3,
    "POST /api/v3/memories/add": 1,
    "POST /api/v3/collab/projects/P/activity": 1,
  });
  const stopMe = engine.only("GET", "/api/v3/me");
  assert.equal(stopMe[0].query.include, "assistant_scope,session");
  assert.equal(stopMe[0].query.session_id, "proj-1");
  assert.equal(stopMe[1].query.include, "assistant_scope,session");
  assert.equal(stopMe[1].query.session_id, "proj-1");
  assert.equal(stopMe[2].query.include, "assistant_scope,anchors,session");
  assert.equal(stopMe[2].query.session_id, "proj-1");
  assert.equal(engine.only("POST", "/api/v3/memories/add")[0].body.project_id, "P");

  // Turn 3 via recall + recordLive in agent_memory mode (no activity): 1 GET /me in recall + 2 GET /me in Stop = 3 total, 0 POST /sessions.
  const agentConfig = { ...config, memory: "agent_memory" };
  engine.requests.length = 0;
  history.turn("t3");
  await recall(
    { session_id: "proj-1", prompt_id: "t3", cwd, transcript_path: history.file, prompt: "Third prompt in agent_memory mode" },
    { config: agentConfig, debug() {} },
  );
  const liveCommitted = await recordLive(
    { config: agentConfig, hostSessionId: "proj-1", cwd, debug() {} },
    async () => ({
      messages: [
        { message_id: "u:t3", sender_id: "alice", role: "user", content: "third prompt", timestamp: 1796600002000 },
        { message_id: "a:t3", sender_id: "claude-code", role: "assistant", content: "third reply", timestamp: 1796600003000 },
      ],
    }),
  );
  assert.equal(liveCommitted, 2);
  assert.deepEqual(countByRoute(engine.requests), {
    "GET /api/v3/me": 3,
    "POST /api/v3/memories/search": 1,
    "POST /api/v3/memories/add": 1,
  });
});

test("steady-state personal session checks recording-check once, does not rewrite state on Turn 2, and rechecks before server session exists (B1)", async (t) => {
  const box = sandbox({ url: "http://127.0.0.1:1", key: KEY });
  const cwd = fs.realpathSync(box.home);
  const engine = await startFakeEngine({
    transport: "fetch",
    projects: [{ id: "P", name: "Other", access: "member" }],
    anchors: { "git_remote=example.invalid/org/other": "P" },
  });
  t.after(() => engine.close());
  const config = {
    ...loadConfig(box.env),
    url: engine.url,
    key: KEY,
    subject: "alice",
    dataDir: box.dataDir,
    consolidateAuto: false,
    fetchImpl: engine.fetchImpl,
  };
  const history = transcript(box.home);

  // Turn 1: opens personal session after exactly 1 recording-check; Turn 1 Stop skips repeat check once confirmed.
  history.turn("t1");
  await recall(
    { session_id: "pers-1", prompt_id: "t1", cwd, transcript_path: history.file, prompt: "Help me draft a personal note about SQLite WAL" },
    { config, debug() {} },
  );
  assert.equal(engine.only("POST", "/api/v3/me/recording-check").length, 1);
  assert.equal(readState(box.dataDir, "pers-1").personalCheck, "verified");
  assert.equal(readState(box.dataDir, "pers-1").autoConfirmed, true);
  assert.equal(
    await captureTurn({ id: "pers-1", turn: "t1", cwd, transcript: history.file, primary: true }, { config, debug() {} }, makeReader("t1")),
    2,
  );
  assert.equal(engine.only("POST", "/api/v3/me/recording-check").length, 1);
  assert.equal("project_id" in engine.only("POST", "/api/v3/memories/add")[0].body, false);

  // Turn 2: automaticDecision does NOT rewrite state or re-call recording-check; recall+capture make 0 recording-check & 0 POST /sessions.
  engine.requests.length = 0;
  history.turn("t2");
  const stPath = statePath(box.dataDir, "pers-1");
  const beforeDecision = fs.readFileSync(stPath, "utf8");
  const mtimeBefore = fs.statSync(stPath).mtimeMs;
  await ensureSessionDetail(createClient(config), { hostSessionId: "pers-1", dataDir: box.dataDir, cwd, debug() {} });
  assert.equal(fs.readFileSync(stPath, "utf8"), beforeDecision);
  assert.equal(fs.statSync(stPath).mtimeMs, mtimeBefore);
  assert.equal(engine.only("POST", "/api/v3/me/recording-check").length, 0);
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);

  engine.requests.length = 0;
  await recall(
    { session_id: "pers-1", prompt_id: "t2", cwd, transcript_path: history.file, prompt: "Continue the personal note about WAL checkpoints" },
    { config, debug() {} },
  );
  assert.equal(
    await captureTurn({ id: "pers-1", turn: "t2", cwd, transcript: history.file, primary: true }, { config, debug() {} }, makeReader("t2")),
    2,
  );
  assert.deepEqual(countByRoute(engine.requests), {
    "GET /api/v3/me": 3,
    "POST /api/v3/memories/search": 1,
    "POST /api/v3/memories/add": 1,
  });

  // B1 regression: SessionStart checks recording-check (pause: false) BEFORE any server session exists.
  // If user then submits a pending join request (or becomes former_project) before Turn 1, Turn 1 MUST re-check and pause.
  const b1 = await sessionNotice({ session_id: "pers-b1", cwd }, { config, debug() {} });
  assert.equal(b1.on, true);
  assert.equal(engine.sessions.has("pers-b1"), false);
  assert.equal(readState(box.dataDir, "pers-b1").personalCheck, "verified");
  assert.notEqual(readState(box.dataDir, "pers-b1").autoConfirmed, true);

  engine.requests.length = 0;
  engine.setRecordingCheck(() => ({ pause: true, pending_approval: true }));
  const blocked = await recall(
    { session_id: "pers-b1", prompt_id: "b1-t1", cwd, transcript_path: history.file, prompt: "Should pause while pending approval" },
    { config, debug() {} },
  );
  assert.equal(blocked, undefined);
  assert.equal(engine.only("POST", "/api/v3/me/recording-check").length, 1);
  assert.equal(engine.sessions.has("pers-b1"), false);
  assert.equal(readState(box.dataDir, "pers-b1").awaitingProject, true);

  // awaitingProject negative case: subsequent turn MUST keep calling recording-check while awaiting approval.
  engine.requests.length = 0;
  await recall(
    { session_id: "pers-b1", prompt_id: "b1-t2", cwd, transcript_path: history.file, prompt: "Still awaiting approval" },
    { config, debug() {} },
  );
  assert.equal(engine.only("POST", "/api/v3/me/recording-check").length, 1);
  assert.equal(engine.sessions.has("pers-b1"), false);
});

test("console scope toggles (project mode and outside_projects) take effect immediately on both recall and capture", async (t) => {
  const box = sandbox({ url: "http://127.0.0.1:1", key: KEY });
  const cwd = fs.realpathSync(box.home);
  const scope = { outside_projects: true, project_modes: { P: "collab" } };
  const engine = await startFakeEngine({
    transport: "fetch",
    projects: [{ id: "P", name: "Primary", access: "member" }],
    anchors: { ["path=" + cwd]: "P" },
    assistantScope: scope,
  });
  t.after(() => engine.close());
  const config = {
    ...loadConfig(box.env),
    url: engine.url,
    key: KEY,
    subject: "alice",
    dataDir: box.dataDir,
    consolidateAuto: false,
    fetchImpl: engine.fetchImpl,
  };
  const history = transcript(box.home);

  history.turn("t1");
  await recall(
    { session_id: "live-1", prompt_id: "t1", cwd, transcript_path: history.file, prompt: "How does our worker queue handle retries?" },
    { config, debug() {} },
  );
  assert.equal(
    await captureTurn({ id: "live-1", turn: "t1", cwd, transcript: history.file, primary: true }, { config, debug() {} }, makeReader("t1")),
    2,
  );

  // Turn 2a: recall is allowed while P is collab; then user immediately disables P in Console BEFORE Stop arrives.
  // Stop MUST fetch a fresh GET /me (not short-circuit locally) and block capture with 0 POST /memories/add.
  history.turn("t2");
  await recall(
    { session_id: "live-1", prompt_id: "t2", cwd, transcript_path: history.file, prompt: "Allowed on recall before console toggle" },
    { config, debug() {} },
  );
  scope.project_modes.P = "off";
  engine.requests.length = 0;
  await assert.rejects(
    () => captureTurn(
      { id: "live-1", turn: "t2", cwd, transcript: history.file, primary: true },
      { config, debug() {} },
      makeReader("t2"),
    ),
    { code: "AUTOMATIC_MEMORY_OFF" },
  );
  assert.equal(engine.only("GET", "/api/v3/me").length, 1, "Stop must hit live GET /me and observe project off immediately");
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);

  // Turn 2b: recall while P is off must also stop immediately with 0 search.
  engine.requests.length = 0;
  history.turn("t2b");
  const blockedRecall = await recall(
    { session_id: "live-1", prompt_id: "t2b", cwd, transcript_path: history.file, prompt: "Should not search while project is off" },
    { config, debug() {} },
  );
  assert.deepEqual(blockedRecall, {
    additionalContext: "EverOS automatic memory is paused for this conversation. Do not call EverOS tools unless the user explicitly asks.",
  });
  assert.equal(engine.only("GET", "/api/v3/me").length, 1);
  assert.equal(engine.only("POST", "/api/v3/memories/search").length, 0);

  // Immediately re-enable project P in Console: BOTH recall AND Stop capture resume immediately.
  scope.project_modes.P = "collab";
  engine.requests.length = 0;
  history.turn("t3");
  await recall(
    { session_id: "live-1", prompt_id: "t3", cwd, transcript_path: history.file, prompt: "Search and capture resume immediately once project is back on" },
    { config, debug() {} },
  );
  const resumedCapture = await captureTurn(
    { id: "live-1", turn: "t3", cwd, transcript: history.file, primary: true },
    { config, debug() {} },
    makeReader("t3"),
  );
  assert.equal(resumedCapture, 2);
  assert.equal(engine.only("POST", "/api/v3/memories/search").length, 1);
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 1);

  // Personal session outside_projects toggle takes effect immediately.
  const personalEngine = await startFakeEngine({
    transport: "fetch",
    projects: [],
    anchors: {},
    assistantScope: scope,
  });
  t.after(() => personalEngine.close());
  const pConfig = { ...config, url: personalEngine.url, fetchImpl: personalEngine.fetchImpl };
  scope.outside_projects = false;
  assert.deepEqual(
    await recall({ session_id: "out-1", prompt_id: "o1", cwd, transcript_path: history.file, prompt: "Blocked while outside_projects is false" }, { config: pConfig, debug() {} }),
    {
      additionalContext: "EverOS automatic memory is paused for this conversation. Do not call EverOS tools unless the user explicitly asks.",
    },
  );
  assert.equal(personalEngine.only("POST", "/api/v3/memories/search").length, 0);
  scope.outside_projects = true;
  await recall({ session_id: "out-1", prompt_id: "o2", cwd, transcript_path: history.file, prompt: "Allowed immediately when outside_projects becomes true" }, { config: pConfig, debug() {} });
  assert.equal(personalEngine.only("POST", "/api/v3/memories/search").length, 1);
});

test("legacy server without GET /me include fields falls back cleanly and still skips steady-state POST /sessions", async (t) => {
  const box = sandbox({ url: "http://127.0.0.1:1", key: KEY });
  const cwd = fs.realpathSync(box.home);
  const engine = await startFakeEngine({
    transport: "fetch",
    legacyMe: true,
    projects: [{ id: "P", name: "Primary", access: "member" }],
    anchors: { ["path=" + cwd]: "P" },
  });
  t.after(() => engine.close());
  const config = {
    ...loadConfig(box.env),
    url: engine.url,
    key: KEY,
    subject: "alice",
    dataDir: box.dataDir,
    consolidateAuto: false,
    fetchImpl: engine.fetchImpl,
  };
  const history = transcript(box.home);

  history.turn("t1");
  await recall(
    { session_id: "leg-1", prompt_id: "t1", cwd, transcript_path: history.file, prompt: "Check backward compatibility against an older server" },
    { config, debug() {} },
  );
  assert.equal(
    await captureTurn({ id: "leg-1", turn: "t1", cwd, transcript: history.file, primary: true }, { config, debug() {} }, makeReader("t1")),
    2,
  );
  assert.ok(engine.only("GET", "/api/v3/me/assistant-scope").length >= 1);
  assert.ok(engine.only("GET", "/api/v3/projects/P").length >= 1);
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 1);

  engine.requests.length = 0;
  history.turn("t2");
  await recall(
    { session_id: "leg-1", prompt_id: "t2", cwd, transcript_path: history.file, prompt: "Second turn on legacy server still skips POST /sessions" },
    { config, debug() {} },
  );
  assert.equal(
    await captureTurn({ id: "leg-1", turn: "t2", cwd, transcript: history.file, primary: true }, { config, debug() {} }, makeReader("t2")),
    2,
  );
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);
  assert.equal(engine.only("POST", "/api/v3/memories/add")[0].body.project_id, "P");
});

test("project add and /everos:off seal both pass project_id so demotion returns 403 silently without detaching to personal (B2)", async (t) => {
  const box = sandbox({ url: "http://127.0.0.1:1", key: KEY });
  const cwd = fs.realpathSync(box.home);
  const projects = [{ id: "P", name: "Primary", access: "member" }];
  const engine = await startFakeEngine({
    transport: "fetch",
    projects,
    anchors: { ["path=" + cwd]: "P" },
  });
  t.after(() => engine.close());
  let demoteOnAdd = false;
  const addStatuses = [];
  const racingFetch = async (url, init) => {
    if (demoteOnAdd && String(url).endsWith("/api/v3/memories/add") && init?.method === "POST") {
      projects[0].access = "viewer";
    }
    const res = await engine.fetchImpl(url, init);
    if (String(url).endsWith("/api/v3/memories/add") && init?.method === "POST") {
      addStatuses.push(res.status);
    }
    return res;
  };
  const config = {
    ...loadConfig(box.env),
    url: engine.url,
    key: KEY,
    subject: "alice",
    dataDir: box.dataDir,
    consolidateAuto: false,
    fetchImpl: racingFetch,
  };
  const history = transcript(box.home);

  history.turn("t1");
  await recall(
    { session_id: "race-1", prompt_id: "t1", cwd, transcript_path: history.file, prompt: "Establish project session before demotion race" },
    { config, debug() {} },
  );
  assert.equal(
    await captureTurn({ id: "race-1", turn: "t1", cwd, transcript: history.file, primary: true }, { config, debug() {} }, makeReader("t1")),
    2,
  );
  assert.equal(engine.sessions.get("race-1").project_id, "P");
  assert.equal(engine.sessions.get("race-1").turns.length, 2);

  // Race: demoted to viewer right before POST /memories/add arrives.
  history.turn("t2");
  await recall(
    { session_id: "race-1", prompt_id: "t2", cwd, transcript_path: history.file, prompt: "This turn should fail closed on 403 without breaking user" },
    { config, debug() {} },
  );
  engine.requests.length = 0;
  addStatuses.length = 0;
  demoteOnAdd = true;
  const committed = await captureTurn(
    { id: "race-1", turn: "t2", cwd, transcript: history.file, primary: true },
    { config, debug() {} },
    makeReader("t2"),
  );
  assert.equal(committed, 0);
  const turn2Adds = engine.only("POST", "/api/v3/memories/add");
  assert.equal(turn2Adds.length, 1, "Turn 2 must actually attempt POST /memories/add");
  assert.equal(turn2Adds[0].body.project_id, "P");
  assert.deepEqual(addStatuses, [403]);
  assert.equal(engine.sessions.get("race-1").project_id, "P");
  assert.equal(engine.sessions.get("race-1").turns.length, 2);

  // B2 regression: running /everos:off after demotion calls sealDetail which MUST also pass project_id="P",
  // receive 403 silently without failing /everos:off, and keep session.project_id === "P".
  engine.requests.length = 0;
  addStatuses.length = 0;
  const offRes = await recall(
    { session_id: "race-1", prompt_id: "t3", cwd, transcript_path: history.file, prompt: "/everos:off" },
    { config, debug() {} },
  );
  assert.match(offRes.stop, /upload is off/);
  const sealAdds = engine.only("POST", "/api/v3/memories/add");
  assert.equal(sealAdds.length, 1);
  assert.equal(sealAdds[0].body.end_of_session, true);
  assert.equal(sealAdds[0].body.project_id, "P");
  assert.deepEqual(addStatuses, [403]);
  assert.equal(engine.sessions.get("race-1").project_id, "P");
});

test("skip-open recovery handles mid-write 410, 404 re-open, missing connKey, and concurrent /off privacyGen race (S1/S2)", async (t) => {
  const box = sandbox({ url: "http://127.0.0.1:1", key: KEY });
  const cwd = fs.realpathSync(box.home);
  const engine = await startFakeEngine({
    transport: "fetch",
    projects: [{ id: "P", name: "Primary", access: "member" }],
    anchors: { ["path=" + cwd]: "P" },
  });
  t.after(() => engine.close());
  let onAddHook = null;
  const racingFetch = async (url, init) => {
    if (onAddHook && String(url).endsWith("/api/v3/memories/add") && init?.method === "POST") {
      await onAddHook();
    }
    return engine.fetchImpl(url, init);
  };
  const config = {
    ...loadConfig(box.env),
    url: engine.url,
    key: KEY,
    subject: "alice",
    dataDir: box.dataDir,
    consolidateAuto: false,
    fetchImpl: racingFetch,
  };
  const history = transcript(box.home);

  // 1) Mid-write 410 purge when POST /sessions was skipped: proves POST /memories/add ran BEFORE POST /sessions, then rotated to -r2.
  history.turn("t1");
  await recall(
    { session_id: "p410", prompt_id: "t1", cwd, transcript_path: history.file, prompt: "Open project session before purge" },
    { config, debug() {} },
  );
  assert.equal(
    await captureTurn({ id: "p410", turn: "t1", cwd, transcript: history.file, primary: true }, { config, debug() {} }, makeReader("t1")),
    2,
  );
  assert.equal(engine.sessions.get("p410").turns.length, 2);

  engine.requests.length = 0;
  onAddHook = () => {
    onAddHook = null;
    engine.sessions.delete("p410");
    engine.purged.add("p410");
  };
  history.turn("t2");
  const written = await recordLive(
    { config, hostSessionId: "p410", cwd, debug() {} },
    async () => ({
      messages: [
        { message_id: "u:t2", sender_id: "alice", role: "user", content: "after purge prompt", timestamp: 1796600002000 },
        { message_id: "a:t2", sender_id: "claude-code", role: "assistant", content: "after purge reply", timestamp: 1796600003000 },
      ],
    }),
  );
  assert.equal(written, 2);
  const firstAddIdx = engine.requests.findIndex((r) => r.method === "POST" && r.path === "/api/v3/memories/add");
  const firstOpenIdx = engine.requests.findIndex((r) => r.method === "POST" && r.path === "/api/v3/sessions");
  assert.ok(firstAddIdx >= 0 && firstOpenIdx > firstAddIdx, "steady-state POST /sessions was skipped before mid-write 410 triggered rotation");
  assert.equal(readState(box.dataDir, "p410").engineSessionId, "p410-r2");
  assert.equal(engine.sessions.get("p410-r2")?.project_id, "P");
  assert.equal(engine.sessions.get("p410-r2")?.turns.length, 2);

  // 2) Server-missing session recovery: if server no longer holds session, GET /me reports missing -> re-opens via POST /sessions.
  engine.sessions.delete("p410-r2");
  engine.requests.length = 0;
  const reopened = await ensureSessionDetail(createClient(config), {
    hostSessionId: "p410",
    dataDir: box.dataDir,
    cwd,
    debug() {},
  });
  assert.equal(reopened.id, "p410-r2");
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 1);

  // 3) S2 connKey guard: missing connKey in state refuses skip and opens cleanly.
  updateState(box.dataDir, "p410", { connKey: undefined });
  engine.requests.length = 0;
  await ensureSessionDetail(createClient(config), {
    hostSessionId: "p410",
    dataDir: box.dataDir,
    cwd,
    debug() {},
  });
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 1);

  // 4) S1 regression: concurrent /off->/on (privacyGen bump) and /off during 410 must abort silently without creating -r2.
  for (const scenario of ["off_then_on", "off_only"]) {
    const sid = `s1-${scenario}`;
    history.turn(sid);
    await recall({ session_id: sid, prompt_id: `${sid}-1`, cwd, transcript_path: history.file, prompt: "Establish session" }, { config, debug() {} });
    const genBefore = readState(box.dataDir, sid).privacyGen ?? 0;
    const connKeyBefore = readState(box.dataDir, sid).connKey;
    engine.requests.length = 0;
    onAddHook = () => {
      onAddHook = null;
      engine.sessions.delete(sid);
      engine.purged.add(sid);
      updateState(box.dataDir, sid, {
        upload: scenario === "off_then_on",
        privacyGen: genBefore + (scenario === "off_then_on" ? 2 : 1),
      });
    };
    const res = await writeTurn(createClient(config), {
      hostSessionId: sid,
      dataDir: box.dataDir,
      cwd,
      expectedPrivacyGen: genBefore,
      expectedConnKey: connKeyBefore,
      debug() {},
      messages: [{ message_id: `u:${sid}`, sender_id: "alice", role: "user", content: "race msg", timestamp: 1796600004000 }],
    });
    assert.equal(res, 0, `${scenario}: writeTurn must return 0 without throwing`);
    assert.equal(engine.sessions.has(`${sid}-r2`), false, `${scenario}: stale turn must not rotate session on engine`);
    assert.equal(readState(box.dataDir, sid).engineSessionId, undefined, `${scenario}: stale turn must not mutate local engineSessionId`);
  }
});

test("real Hook subprocess capture.js stays fail-open (exit 0, empty stdout) on mid-write 403 demotion, mid-write 409 archive, and unreachable engine", async (t) => {
  const realProjects = [{ id: "P", name: "Primary", access: "member", archived_at: null }];
  const anchors = {};
  const realEngine = await startFakeEngine({ projects: realProjects, anchors });
  t.after(() => realEngine.close());

  // Transparent loopback proxy that triggers race mutations right before POST /memories/add reaches realEngine,
  // ensuring the real capture.js subprocess actually hits HTTP 403 / 409 on POST /memories/add instead of short-circuiting.
  let onAddForward = null;
  const proxyAddStatuses = [];
  const proxy = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      if (req.method === "POST" && req.url === "/api/v3/memories/add" && onAddForward) {
        onAddForward();
      }
      const upstream = await fetch(`${realEngine.url}${req.url}`, {
        method: req.method,
        headers: {
          ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
          ...(req.headers["content-type"] ? { "content-type": req.headers["content-type"] } : {}),
        },
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });
      const out = Buffer.from(await upstream.arrayBuffer());
      if (req.method === "POST" && req.url === "/api/v3/memories/add") {
        proxyAddStatuses.push(upstream.status);
      }
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(out);
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => { proxy.closeAllConnections?.(); return new Promise((resolve) => proxy.close(resolve)); });
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

  const makeNextTranscript = (dir, promptId, text) => {
    const file = path.join(dir, `${promptId}.jsonl`);
    fs.writeFileSync(file, [
      fs.readFileSync(FIXTURE, "utf8").trimEnd(),
      JSON.stringify({ type: "user", uuid: `u-${promptId}`, isSidechain: false, promptId, promptSource: "typed", timestamp: "2026-09-10T11:00:00.000Z", message: { role: "user", content: text } }),
      JSON.stringify({ type: "assistant", uuid: `a-${promptId}`, isSidechain: false, requestId: `req-${promptId}`, timestamp: "2026-09-10T11:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: `reply ${promptId}` }] } }),
    ].join("\n"));
    return file;
  };

  // Case A: real mid-write 403 demotion in capture.js subprocess.
  const box403 = sandbox({ url: proxyUrl, key: KEY });
  const cwd403 = fs.realpathSync(box403.home);
  anchors["path=" + cwd403] = "P";
  const env403 = { ...box403.env, EVEROS_URL: proxyUrl, EVEROS_KEY: KEY };
  const init403 = await runHookScript(
    "hooks/scripts/capture.js",
    { session_id: "sub-403", prompt_id: "prompt-A", transcript_path: FIXTURE, cwd: cwd403, hook_event_name: "Stop" },
    env403,
  );
  assert.equal(init403.code, 0);
  assert.equal(realEngine.sessions.get("sub-403")?.project_id, "P");
  proxyAddStatuses.length = 0;
  realEngine.requests.length = 0;
  onAddForward = () => { realProjects[0].access = "viewer"; onAddForward = null; };
  const t403 = makeNextTranscript(box403.home, "prompt-403", "demotion race turn");
  const r403 = await runHookScript(
    "hooks/scripts/capture.js",
    { session_id: "sub-403", prompt_id: "prompt-403", transcript_path: t403, cwd: cwd403, hook_event_name: "Stop" },
    env403,
  );
  assert.equal(r403.code, 0);
  assert.equal(r403.stdout, "");
  assert.deepEqual(proxyAddStatuses, [403], "capture.js subprocess must actually hit HTTP 403 on POST /memories/add");
  assert.equal(realEngine.only("POST", "/api/v3/memories/add")[0].body.project_id, "P");
  assert.equal(realEngine.sessions.get("sub-403")?.project_id, "P");

  // Case B: real mid-write 409 archived project in capture.js subprocess (fresh sandbox + session).
  realProjects[0].access = "member";
  realProjects[0].archived_at = null;
  const box409 = sandbox({ url: proxyUrl, key: KEY });
  const cwd409 = fs.realpathSync(box409.home);
  anchors["path=" + cwd409] = "P";
  const env409 = { ...box409.env, EVEROS_URL: proxyUrl, EVEROS_KEY: KEY };
  const init409 = await runHookScript(
    "hooks/scripts/capture.js",
    { session_id: "sub-409", prompt_id: "prompt-A", transcript_path: FIXTURE, cwd: cwd409, hook_event_name: "Stop" },
    env409,
  );
  assert.equal(init409.code, 0);
  assert.equal(realEngine.sessions.get("sub-409")?.project_id, "P");
  proxyAddStatuses.length = 0;
  realEngine.requests.length = 0;
  onAddForward = () => { realProjects[0].archived_at = "2026-12-23T00:00:00Z"; onAddForward = null; };
  const t409 = makeNextTranscript(box409.home, "prompt-409", "archive race turn");
  const r409 = await runHookScript(
    "hooks/scripts/capture.js",
    { session_id: "sub-409", prompt_id: "prompt-409", transcript_path: t409, cwd: cwd409, hook_event_name: "Stop" },
    env409,
  );
  assert.equal(r409.code, 0);
  assert.equal(r409.stdout, "");
  assert.deepEqual(proxyAddStatuses, [409], "capture.js subprocess must actually hit HTTP 409 on POST /memories/add");
  assert.equal(realEngine.only("POST", "/api/v3/memories/add")[0].body.project_id, "P");
  assert.equal(realEngine.sessions.get("sub-409")?.project_id, "P");

  // Case C: real unreachable engine in fresh unbound sandbox (no local targetPaused/turnAuth short-circuit).
  const down = await deadUrl();
  const boxNet = sandbox({ url: down, key: KEY });
  const cwdNet = fs.realpathSync(boxNet.home);
  const rNet = await runHookScript(
    "hooks/scripts/capture.js",
    { session_id: "sub-net", prompt_id: "prompt-A", transcript_path: FIXTURE, cwd: cwdNet, hook_event_name: "Stop" },
    { ...boxNet.env, EVEROS_URL: down, EVEROS_KEY: KEY },
  );
  assert.equal(rNet.code, 0);
  assert.equal(rNet.stdout, "");
  assert.match(rNet.stderr, /failed|ECONNREFUSED|unreachable|automatic_memory_off|Automatic memory is off|fetch/i);
});

test("trust boundary: identityResult rejects malformed anchors and sessionLocation fails closed on empty/non-string project_id (S3)", async (t) => {
  const cleaned = identityResult({
    management: false,
    subject: { id: "alice", name: "Alice", secret: "drop-me" },
    projects: [
      {
        id: "P",
        name: "Primary",
        access: "member",
        extra: "drop",
        anchors: [{ kind: "git_remote", value: "example.invalid/org/repo", extra: "drop" }],
      },
      {
        id: "Q",
        name: "Corrupt",
        access: "member",
        anchors: [{ kind: "path", value: "/ok" }, null],
      },
    ],
    assistant_scope: { outside_projects: true, project_modes: { P: "collab" }, leaked: 1 },
    session: { status: "ok", id: "s1", project_id: "P", mode: "auto", last_seq: 4, extra: "drop" },
  });
  assert.deepEqual(cleaned.projects[0].anchors, [{ kind: "git_remote", value: "example.invalid/org/repo" }]);
  assert.equal("anchors" in cleaned.projects[1], false, "malformed anchor list must be omitted rather than partially filtered");
  assert.deepEqual(cleaned.assistant_scope, { outside_projects: true, project_modes: { P: "collab" } });
  assert.deepEqual(cleaned.session, { status: "ok", id: "s1", project_id: "P", mode: "auto", last_seq: 4 });

  const box = sandbox({ url: "http://127.0.0.1:1", key: KEY });
  const cwd = fs.realpathSync(box.home);
  const engine = await startFakeEngine({ transport: "fetch", projects: [{ id: "P", name: "Primary", access: "member" }] });
  t.after(() => engine.close());
  const client = createClient({ url: engine.url, key: KEY, subject: "alice", fetchImpl: engine.fetchImpl });

  for (const badProjectId of ["", "   ", 123, {}]) {
    const loc = await sessionLocation(client, {
      hostSessionId: "s-bad",
      dataDir: box.dataDir,
      cwd,
      me: {
        subject: { id: "alice", name: "Alice" },
        projects: [{ id: "P", name: "Primary", access: "member" }],
        session: { status: "ok", id: "s-bad", project_id: badProjectId, mode: "auto", last_seq: 1 },
      },
    });
    assert.equal(loc.project, undefined, `malformed project_id ${JSON.stringify(badProjectId)} must fail closed to undefined`);
  }
});
