import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { runCommand } from "../hooks/scripts/lib/commands.js";
import {
  ensureConnectionScope,
  pruneState,
  readState,
  readStateDetail,
  statePath,
  updateState,
} from "../hooks/scripts/lib/state.js";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { appendJsonl, assistantLine, userLine, compactBoundary } from "./helpers/agent-fixtures.js";

const RECALL = "hooks/scripts/recall.js";
const CAPTURE = "hooks/scripts/capture.js";
const FLUSH = "hooks/scripts/flush.js";
const START = "hooks/scripts/session-start.js";
const GUARD = "hooks/scripts/tool-guard.js";
const ARTIFACT = "hooks/scripts/artifact.js";

test("corrupt/unreadable session state fails closed across all hooks and MCP guard, and /everos:off or /on recovers", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "corrupt-state-1";
  const transcript = path.join(box.home, "corrupt.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 10, 0, 0);
  appendJsonl(transcript, userLine("u1", "p1", "should not leak when state corrupt", t0));
  appendJsonl(transcript, assistantLine("a1", "p1", "reply", t0 + 100));

  const file = statePath(box.dataDir, sid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{corrupt json!!!");

  try {
    const detail = readStateDetail(box.dataDir, sid);
    assert.equal(detail.ok, false);
    assert.equal(detail.state.upload, false);

    const startRes = await runHookScript(START, { session_id: sid, cwd: box.home }, box.env);
    assert.match(startRes.json?.systemMessage ?? "", /unreadable/i);

    const recallRes = await runHookScript(
      RECALL,
      { session_id: sid, prompt_id: "p1", prompt: "explain authentication retry policy", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    assert.equal(recallRes.stdout, "");

    const capRes = await runHookScript(
      CAPTURE,
      { session_id: sid, prompt_id: "p1", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    assert.equal(capRes.stdout, "");

    const flushRes = await runHookScript(
      FLUSH,
      { session_id: sid, hook_event_name: "SessionEnd", cwd: box.home },
      box.env,
    );
    assert.equal(flushRes.stdout, "");

    const guardRes = await runHookScript(
      GUARD,
      { session_id: sid, hook_event_name: "PreToolUse", tool_name: "mcp__plugin_everos_everos__memory_search" },
      box.env,
    );
    assert.equal(guardRes.json?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(guardRes.json?.hookSpecificOutput?.permissionDecisionReason ?? "", /unreadable/i);

    const statusRes = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:status", cwd: box.home }, box.env);
    assert.match(statusRes.json?.stopReason ?? "", /unreadable/i);

    // Zero network traffic while state is corrupt.
    assert.deepEqual(engine.requests, []);

    // Explicit /everos:off resets the corrupt state safely to upload: false.
    const offRes = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:off", cwd: box.home }, box.env);
    assert.match(offRes.json?.stopReason ?? "", /upload is off/i);
    const recovered = readStateDetail(box.dataDir, sid);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.state.upload, false);
  } finally {
    await engine.close();
  }
});

test("late Stop after /off->/on is rejected, multi-batch /sync aborts on /off, and connections isolate caches while preserving /off", async () => {
  const engineA = await startFakeEngine();
  const engineB = await startFakeEngine();
  const box = sandbox({ url: engineA.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "gen-iso-1";
  const transcript = path.join(box.home, "gen.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 10, 0, 0);
  appendJsonl(transcript, userLine("u1", "p1", "initial turn before off", t0));
  appendJsonl(transcript, assistantLine("a1", "p1", "initial reply", t0 + 100));

  try {
    // Turn p1 starts under privacyGen 0.
    await runHookScript(
      RECALL,
      { session_id: sid, prompt_id: "p1", prompt: "initial turn before off", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    // User turns upload off, then back on -> privacyGen advances to 2.
    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:off", cwd: box.home }, box.env);
    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:on", cwd: box.home }, box.env);

    // Late Stop for p1 (authorized under privacyGen 0) must be rejected even though upload is back on.
    await runHookScript(
      CAPTURE,
      { session_id: sid, prompt_id: "p1", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    assert.equal(engineA.only("POST", "/api/v3/memories/add").length, 0);

    // Multi-batch /sync (600 messages = 2 batches) aborts before batch 2 if /off lands during batch 1.
    const bigSid = "sync-abort-1";
    const bigTranscript = path.join(box.home, "big.jsonl");
    const lines = [];
    for (let i = 0; i < 300; i += 1) {
      lines.push(JSON.stringify(userLine(`bu-${i}`, `bp-${i}`, `batch question ${i}`, t0 + i * 200)));
      lines.push(JSON.stringify(assistantLine(`ba-${i}`, `bp-${i}`, `batch answer ${i}`, t0 + i * 200 + 50)));
    }
    fs.writeFileSync(bigTranscript, `${lines.join("\n")}\n`);

    let addCalls = 0;
    engineA.setFailAdd((body) => {
      if (body.session_id !== bigSid) return null;
      addCalls += 1;
      if (addCalls === 1) {
        // Flip /off right as batch 1 is processed.
        updateState(box.dataDir, bigSid, { upload: false, privacyGen: 99, hadOffGap: true });
      }
      return null;
    });
    const configA = {
      url: engineA.url,
      key: KEY,
      subject: "alice",
      profile: "default",
      dataDir: box.dataDir,
      memory: "agent_memory",
      lang: "en",
      recallTimeoutMs: 5000,
    };
    const syncOut = await runCommand(
      { name: "sync" },
      { session_id: bigSid, cwd: box.home, transcript_path: bigTranscript },
      { config: configA, debug: () => {} },
    );
    assert.match(syncOut.stop, /stopped/i);
    assert.equal(addCalls, 1, "batch 2 must never fire after /off");
    const afterAbort = readState(box.dataDir, bigSid);
    assert.equal(afterAbort.upload, false);
    assert.equal(afterAbort.hadOffGap, true);
    assert.equal(afterAbort.allowedTurns, undefined, "stale allowedTurns must not be written after /off");
    engineA.setFailAdd(null);

    // Connection isolation: caches are isolated per engine URL/profile/key, while global upload: false persists.
    const isoSid = "conn-iso-1";
    const configB = { ...configA, url: engineB.url };
    ensureConnectionScope(box.dataDir, isoSid, configA);
    updateState(box.dataDir, isoSid, {
      ledger: { tasks: ["t1"], lines: [], states: [], constraints: ["c1@v1"], experiences: [] },
      allowedTurns: ["p1"],
      boundProject: { id: "P1", name: "Proj 1" },
      engineCompactions: ["cmp-a"],
      engineCompactionCount: 1,
      upload: false,
    });
    const switched = ensureConnectionScope(box.dataDir, isoSid, configB);
    assert.equal(switched.paused, true);
    assert.equal(switched.ok, false, "do not issue requests for A's session to B");
    assert.equal(switched.state.upload, false);
    assert.equal(switched.state.protectHistory, true);
    assert.deepEqual(switched.state.boundProject, { id: "P1", name: "Proj 1" });

    const restored = ensureConnectionScope(box.dataDir, isoSid, configA);
    assert.equal(restored.ok, true);
    assert.equal(restored.state.hadOffGap, true);
    assert.deepEqual(restored.state.ledger?.constraints, ["c1@v1"]);
    assert.deepEqual(restored.state.boundProject, { id: "P1", name: "Proj 1" });
    assert.equal(restored.state.upload, false);
  } finally {
    await engineA.close();
    await engineB.close();
  }
});

test("project assignment cancels if /off lands while awaiting /me or /sessions (never opens session or flips upload back on)", async () => {
  const dir = tempDir();
  const sid = "sync-race-off-1";
  const transcript = path.join(dir, "race.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 16, 0, 0);
  appendJsonl(transcript, userLine("u1", "p1", "history line", t0));
  appendJsonl(transcript, assistantLine("a1", "p1", "reply line", t0 + 100));

  const engine = await startFakeEngine({
    transport: "fetch",
    projects: [{ id: "B", name: "Project B", access: "member" }],
  });
  const config = {
    url: engine.url,
    key: KEY,
    subject: "alice",
    profile: "default",
    dataDir: dir,
    memory: "agent_memory",
    lang: "en",
    recallTimeoutMs: 5000,
  };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await engine.fetchImpl(url, init);
    if (String(url).endsWith("/api/v3/me")) {
      // Simulate user typing /everos:off while project assignment is awaiting /me.
      await runCommand({ name: "off" }, { session_id: sid, cwd: dir }, { config, debug: () => {} });
    }
    return res;
  };
  try {
    const { assignSessionProject } = await import("../hooks/scripts/lib/session-project.js");
    const out = await assignSessionProject({ hostSessionId: sid, cwd: dir, transcriptPath: transcript, config, projectId: "B" });
    assert.equal(out.status, "changed");
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 0, "must not open session after /off");
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
    const st = readState(dir, sid);
    assert.equal(st.upload, false, "assignment must not overwrite newer /off");
    assert.equal(st.boundProject, undefined);
  } finally {
    globalThis.fetch = prevFetch;
    await engine.close();
  }
});

test("invalid JSON state schema fails closed, unrecorded late Stop is blocked after /on, and corrupt /on recovery forces empty summaries", async () => {
  const dir = tempDir();
  for (const bad of ['{"upload":"false"}', '{"upload":0}', '{"upload":null}', '{"privacyGen":"bad"}', '{"turnAuth":[]}']) {
    const sid = `bad-schema-${Math.random().toString(16).slice(2, 8)}`;
    const file = statePath(dir, sid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bad);
    const d = readStateDetail(dir, sid);
    assert.equal(d.ok, false, `expected corrupt for ${bad}`);
    assert.equal(d.state.upload, false, `expected fail-closed for ${bad}`);
  }

  // Unrecorded old turn (never had turnAuth!) must be blocked after /off -> /on; new turn after /on succeeds.
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "late-unrecorded-1";
  const transcript = path.join(box.home, "late.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 16, 10, 0);
  appendJsonl(transcript, userLine("u-old", "p-old", "turn from before switch without turnAuth", t0));
  appendJsonl(transcript, assistantLine("a-old", "p-old", "old reply", t0 + 100));

  try {
    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:off", cwd: box.home, transcript_path: transcript }, box.env);
    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:on", cwd: box.home, transcript_path: transcript }, box.env);

    // Late Stop for p-old (no turnAuth record, exists at or before privacyFloor) MUST be blocked!
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p-old", cwd: box.home, transcript_path: transcript }, box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);

    // New turn p-new appended strictly after /on is positively proven by privacyFloor and succeeds!
    appendJsonl(transcript, userLine("u-new", "p-new", "fresh turn after on", t0 + 5000));
    appendJsonl(transcript, assistantLine("a-new", "p-new", "fresh reply", t0 + 5100));
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p-new", cwd: box.home, transcript_path: transcript }, box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 1);
    assert.deepEqual(engine.sessions.get(sid).turns.map((m) => m.content), ["fresh turn after on", "fresh reply"]);

    // Corrupt file recovered via /on: pre-existing turns blocked AND hadOffGap forces empty compaction summaries!
    const corruptSid = "corrupt-on-recover-1";
    const cFile = path.join(box.home, "corrupt-rec.jsonl");
    const CANARY = "CORRUPT_RECOVERY_CANARY_7733";
    appendJsonl(cFile, userLine("cu-1", "cp-1", `pre-recovery secret ${CANARY}`, t0));
    appendJsonl(cFile, assistantLine("ca-1", "cp-1", "secret reply", t0 + 100));
    appendJsonl(cFile, compactBoundary("cmp-corrupt", t0 + 200));
    appendJsonl(cFile, {
      type: "user",
      uuid: "cmp-corrupt-sum",
      isCompactSummary: true,
      timestamp: new Date(t0 + 250).toISOString(),
      message: { role: "user", content: `Summary mentioning ${CANARY}` },
    });
    const stFile = statePath(box.dataDir, corruptSid);
    fs.mkdirSync(path.dirname(stFile), { recursive: true });
    fs.writeFileSync(stFile, '{"upload":"corrupt"}');

    await runHookScript(RECALL, { session_id: corruptSid, prompt: "/everos:on", cwd: box.home, transcript_path: cFile }, box.env);
    assert.equal(readState(box.dataDir, corruptSid).hadOffGap, true);
    // Late Stop for pre-recovery turn cp-1 is blocked.
    await runHookScript(CAPTURE, { session_id: corruptSid, prompt_id: "cp-1", cwd: box.home, transcript_path: cFile }, box.env);
    assert.equal(engine.sessions.get(corruptSid), undefined);

    // Post-recovery turn cp-2 succeeds and NEVER leaks CANARY via compaction summary!
    appendJsonl(cFile, userLine("cu-2", "cp-2", "public post-recovery turn", t0 + 5000));
    appendJsonl(cFile, assistantLine("ca-2", "cp-2", "public post-recovery reply", t0 + 5100));
    await runHookScript(CAPTURE, { session_id: corruptSid, prompt_id: "cp-2", cwd: box.home, transcript_path: cFile }, box.env);
    const savedTurns = engine.sessions.get(corruptSid).turns;
    assert.ok(!JSON.stringify(savedTurns).includes(CANARY), "canary must never leak after corrupt /on recovery");
  } finally {
    await engine.close();
  }
});

test("repeated /off while already off still advances privacyGen and cancels concurrent project assignment", async () => {
  const dir = tempDir();
  const sid = "repeat-off-cancels-sync";
  const transcript = path.join(dir, "hist.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 20, 0, 0);
  appendJsonl(transcript, userLine("u1", "p1", "history message", t0));
  appendJsonl(transcript, assistantLine("a1", "p1", "history reply", t0 + 100));

  const engine = await startFakeEngine({
    transport: "fetch",
    projects: [{ id: "B", name: "Project B", access: "member" }],
  });
  const config = {
    url: engine.url,
    key: KEY,
    subject: "alice",
    profile: "default",
    dataDir: dir,
    memory: "agent_memory",
    lang: "en",
    recallTimeoutMs: 5000,
  };

  // Start from upload: false!
  await runCommand({ name: "off" }, { session_id: sid, cwd: dir }, { config, debug: () => {} });
  const genAfterFirstOff = readState(dir, sid).privacyGen;
  assert.equal(readState(dir, sid).upload, false);

  const prevFetch = globalThis.fetch;
  let secondOffReply = null;
  globalThis.fetch = async (url, init) => {
    const res = await engine.fetchImpl(url, init);
    if (String(url).endsWith("/api/v3/me")) {
      // User issues ANOTHER /off while already off during project lookup.
      secondOffReply = await runCommand({ name: "off" }, { session_id: sid, cwd: dir }, { config, debug: () => {} });
    }
    return res;
  };
  try {
    const { assignSessionProject } = await import("../hooks/scripts/lib/session-project.js");
    const out = await assignSessionProject({ hostSessionId: sid, cwd: dir, transcriptPath: transcript, config, projectId: "B" });
    assert.match(secondOffReply.stop, /already off/i, "second /off remains idempotent to the user");
    assert.ok(readState(dir, sid).privacyGen > genAfterFirstOff, "second /off must still bump privacyGen");
    assert.equal(out.status, "changed", "assignment must lose CAS to the newer /off");
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);
    assert.equal(readState(dir, sid).upload, false);
  } finally {
    globalThis.fetch = prevFetch;
    await engine.close();
  }
});

test("log rotation after /on does NOT grant automatic Stop auth to unrecorded turns (only turnAuth or explicit /sync)", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "rotate-no-turnauth-1";
  const transcript = path.join(box.home, "rot-auth.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 20, 10, 0);
  appendJsonl(transcript, userLine("u-pre", "p-pre", "before off", t0));
  appendJsonl(transcript, assistantLine("a-pre", "p-pre", "reply pre", t0 + 100));

  try {
    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:off", cwd: box.home, transcript_path: transcript }, box.env);
    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:on", cwd: box.home, transcript_path: transcript }, box.env);

    // Replace/rotate the file at the same path with a restored file containing an unrecorded turn (no turnAuth).
    fs.unlinkSync(transcript);
    appendJsonl(transcript, userLine("u-restored", "p-restored", "restored off-period secret", t0 + 500));
    appendJsonl(transcript, assistantLine("a-restored", "p-restored", "restored secret reply", t0 + 600));

    // Late Stop for p-restored has NO turnAuth and fileId differs from privacyFloor -> MUST be rejected!
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p-restored", cwd: box.home, transcript_path: transcript }, box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0, "rotated file must not bypass turnAuth");

    // A genuinely new turn carrying current-gen turnAuth (recorded by UserPromptSubmit) succeeds.
    appendJsonl(transcript, userLine("u-fresh", "p-fresh", "genuine post-rotation prompt", t0 + 5000));
    appendJsonl(transcript, assistantLine("a-fresh", "p-fresh", "genuine reply", t0 + 5100));
    await runHookScript(
      RECALL,
      { session_id: sid, prompt_id: "p-fresh", prompt: "genuine post-rotation prompt", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p-fresh", cwd: box.home, transcript_path: transcript }, box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 1);
    assert.deepEqual(engine.sessions.get(sid).turns.map((m) => m.content), ["genuine post-rotation prompt", "genuine reply"]);
  } finally {
    await engine.close();
  }
});

test("artifact hook aborts before putDocument if /off lands during sessionProject AND stops retrying after 409", async () => {
  let putCalls = 0;
  const session = { id: "art-1", subject_id: "alice", project_id: "P1", mode: "auto", last_seq: 0 };
  const openedProjects = [];
  let mode = "block_after_session";
  let onSessionHit = null;
  let onFirstPutHit = null;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      const p = req.url.split("?")[0];
      if (p === "/api/v3/me/assistant-scope" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: { outside_projects: true, project_modes: {} } }));
      }
      if (p === "/api/v3/me" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: { subject: { id: "alice" }, projects: [{ id: "P1", access: "member" }] } }));
      }
      if (p === "/api/v3/sessions/art-1" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: session }));
      }
      if (p === "/api/v3/sessions" && req.method === "POST") {
        openedProjects.push(JSON.parse(raw).project_id);
        if (mode === "block_after_session" && onSessionHit) await onSessionHit();
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ request_id: "r", data: session }));
      }
      if (p === "/api/v3/knowledge/documents" && req.method === "POST") {
        putCalls += 1;
        if (mode === "abort_on_409_retry" && putCalls === 1) {
          if (onFirstPutHit) await onFirstPutHit();
          res.writeHead(409, { "content-type": "application/json" });
          return res.end(JSON.stringify({ request_id: "r", error: { code: "conflict", message: "being read" } }));
        }
        res.writeHead(201, { "content-type": "application/json" });
        return res.end(JSON.stringify({ request_id: "r", data: { doc_id: "d_1", replacing: false } }));
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const box = sandbox({ url, key: KEY });
  const page = path.join(box.home, "report.md");
  fs.writeFileSync(page, "# Secret Draft\nDo not upload after /off.\n");
  const artifactInput = {
    session_id: "art-1",
    cwd: box.home,
    hook_event_name: "PostToolUse",
    tool_name: "Artifact",
    tool_input: { action: "publish", file_path: page },
    tool_response: "Published at https://claude.ai/artifact/abc123",
  };

  try {
    // Case A: /off runs while sessionProject is in flight -> ZERO putDocument calls!
    onSessionHit = async () => {
      await runHookScript(RECALL, { session_id: "art-1", prompt: "/everos:off", cwd: box.home }, box.env);
    };
    await runHookScript(ARTIFACT, artifactInput, box.env);
    assert.deepEqual(openedProjects, ["P1"], "the hook must reach sessionProject before /off");
    assert.equal(readState(box.dataDir, "art-1").upload, false);
    assert.equal(putCalls, 0, "artifact must not call putDocument when /off landed during sessionProject");

    // Case B: turn back on; first putDocument gets 409, /off runs before retry -> retry loop stops at 1!
    await runHookScript(RECALL, { session_id: "art-1", prompt: "/everos:on", cwd: box.home }, box.env);
    assert.equal(readState(box.dataDir, "art-1").upload, true);
    mode = "abort_on_409_retry";
    onSessionHit = null;
    onFirstPutHit = () => runHookScript(RECALL, { session_id: "art-1", prompt: "/everos:off", cwd: box.home }, box.env);
    await runHookScript(ARTIFACT, artifactInput, box.env);
    assert.deepEqual(openedProjects, ["P1"], "steady-state confirmed session skips redundant POST /sessions");
    assert.equal(readState(box.dataDir, "art-1").upload, false);
    assert.equal(putCalls, 1, "artifact 409 retry loop must stop immediately after /off");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test("concurrent /off repairing corrupt state (or advancing off state) cancels earlier-started /on awaiting transcriptFloor", async () => {
  const dir = tempDir();
  const transcript = path.join(dir, "on-race.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 21, 0, 0);
  appendJsonl(transcript, userLine("u1", "p1", "some history", t0));
  appendJsonl(transcript, assistantLine("a1", "p1", "some reply", t0 + 100));

  const config = {
    url: "http://127.0.0.1:1",
    key: KEY,
    subject: "alice",
    profile: "default",
    dataDir: dir,
    memory: "agent_memory",
    lang: "en",
    recallTimeoutMs: 5000,
  };

  // Case A: starting from corrupt state -> /on starts awaiting transcriptFloor, /off repairs to upload:false first.
  const sidCorrupt = "on-race-corrupt";
  const fileA = statePath(dir, sidCorrupt);
  fs.mkdirSync(path.dirname(fileA), { recursive: true });
  fs.writeFileSync(fileA, "{broken");

  const onCorruptP = runCommand({ name: "on" }, { session_id: sidCorrupt, cwd: dir, transcript_path: transcript }, { config, debug: () => {} });
  const offCorruptP = runCommand({ name: "off" }, { session_id: sidCorrupt, cwd: dir }, { config, debug: () => {} });
  const [onCorruptRes, offCorruptRes] = await Promise.all([onCorruptP, offCorruptP]);
  assert.match(offCorruptRes.stop, /upload is off/i);
  assert.match(onCorruptRes.stop, /cancelled/i, "/on must cancel when /off already repaired corrupt state");
  assert.equal(readState(dir, sidCorrupt).upload, false);

  // Case B: starting from valid upload:false -> /on starts awaiting transcriptFloor, newer /off bumps privacyGen first.
  const sidValid = "on-race-valid";
  await runCommand({ name: "off" }, { session_id: sidValid, cwd: dir }, { config, debug: () => {} });
  const onValidP = runCommand({ name: "on" }, { session_id: sidValid, cwd: dir, transcript_path: transcript }, { config, debug: () => {} });
  const offValidP = runCommand({ name: "off" }, { session_id: sidValid, cwd: dir }, { config, debug: () => {} });
  const [onValidRes, offValidRes] = await Promise.all([onValidP, offValidP]);
  assert.match(offValidRes.stop, /already off/i);
  assert.match(onValidRes.stop, /cancelled/i, "/on must cancel when a newer /off landed while awaiting transcriptFloor");
  assert.equal(readState(dir, sidValid).upload, false);
});

test("/on when transcript file does not exist (ENOENT) leaves floor unknown so later restored historical file cannot auto-capture", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "enoent-floor-1";
  const transcript = path.join(box.home, "missing-at-on.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 21, 10, 0);

  try {
    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:off", cwd: box.home, transcript_path: transcript }, box.env);
    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:on", cwd: box.home, transcript_path: transcript }, box.env);
    assert.equal(readState(box.dataDir, sid).privacyFloor, undefined, "ENOENT at /on must not forge an entryIndex:-1 floor");

    // Later a historical file appears at that path containing an unrecorded old turn.
    appendJsonl(transcript, userLine("u-hist", "p-hist", "secret restored history", t0));
    appendJsonl(transcript, assistantLine("a-hist", "p-hist", "secret reply", t0 + 100));
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p-hist", cwd: box.home, transcript_path: transcript }, box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0, "restored file without turnAuth must stay blocked");

    // A genuine turn authorized via UserPromptSubmit (turnAuth) still captures cleanly.
    appendJsonl(transcript, userLine("u-live", "p-live", "genuine new prompt", t0 + 5000));
    appendJsonl(transcript, assistantLine("a-live", "p-live", "genuine reply", t0 + 5100));
    await runHookScript(
      RECALL,
      { session_id: sid, prompt_id: "p-live", prompt: "genuine new prompt", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p-live", cwd: box.home, transcript_path: transcript }, box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 1);
    assert.deepEqual(engine.sessions.get(sid).turns.map((m) => m.content), ["genuine new prompt", "genuine reply"]);
  } finally {
    await engine.close();
  }
});

test("pruneState keeps personal sessions with privacy history (hadOffGap/privacyGen) and structurally corrupt files", () => {
  const dir = tempDir();
  const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  const ageFile = (sid, content) => {
    const file = statePath(dir, sid);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    fs.utimesSync(file, oldTime, oldTime);
    return file;
  };

  const fOffOn = ageFile("priv-off-on", { wrote: false, warned: false, recalls: 1, prompts: {}, upload: true, privacyGen: 2, hadOffGap: true });
  const fBadSchema = ageFile("struct-corrupt", '{"upload":"false"}');
  const fOrdinary = ageFile("ordinary-old", { wrote: false, warned: false, recalls: 1, prompts: {}, upload: true });

  const removed = pruneState(dir, 30);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(fOffOn), true, "personal session with hadOffGap/privacyGen must survive 30-day prune");
  assert.equal(fs.existsSync(fBadSchema), true, "structurally corrupt state must stay paused, never be deleted into default-on");
  assert.equal(fs.existsSync(fOrdinary), false, "untouched ordinary old state is still pruned");
});
