// Follow reads, writes and finalization through standalone packages.
import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { startFakeEngine, KEY } from "../claude-code/tests/helpers/fake-engine.js";
import { sandbox, runHookScript } from "../claude-code/tests/helpers/run-hook.js";
import { captureTurn } from "../codex/hooks/scripts/lib/capture-turn.js";
import { readState, updateState, connectionKey } from "../cursor/hooks/scripts/lib/state.js";
import { loadConfig } from "../cursor/hooks/scripts/lib/config.js";
import { writeCapturedTurns } from "../pi/hooks/scripts/lib/generic-capture.js";

test("permission is checked before resolving even an unknown Stop turn", async t => {
  const scope = { outside_projects: true, project_modes: {} };
  const engine = await startFakeEngine({ transport: "fetch", assistantScope: scope });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const config = { ...loadConfig(box.env), fetchImpl: engine.fetchImpl };
  const seen = [];
  const capture = id => captureTurn({ id, cwd: box.home, transcript: "inactive" },
    { config, debug() {} }, { async resolveTurn() { seen.push(id); return null; } });
  await capture("permitted");
  scope.outside_projects = false;
  await assert.rejects(capture("denied"), /Automatic memory is off/);
  scope.outside_projects = true;
  updateState(box.dataDir, "permitted", { turnAuth: { x: { privacyGen: 0, denied: true } } });
  await captureTurn({ id: "permitted", turn: "x", cwd: box.home, transcript: "inactive" },
    { config, debug() {} }, { async resolveTurn() { seen.push("locally denied"); return null; } });
  assert.deepEqual(seen, ["permitted"]);
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);
});

test("Cursor cannot end a different identity's activity or seal its session", async t => {
  const engine = await startFakeEngine({ projects: [{ id: "p", name: "Project", access: "member" }] });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const config = loadConfig(box.env);
  const input = { hook_event_name: "sessionEnd", conversation_id: "s1", session_id: "s1", cwd: box.home };
  const end = async old => {
    updateState(box.dataDir, "s1", { connKey: connectionKey(old), project: { id: "p" }, initialProject: "p", wrote: true });
    const result = await runHookScript(path.join("..", "cursor", "hooks", "scripts", "flush.js"), input, box.env);
    assert.equal(result.code, 0, result.stderr);
    return engine.requests.filter(r => r.method === "POST").map(r => r.path);
  };
  assert.deepEqual(await end(config), ["/api/v3/collab/projects/p/activity/end", "/api/v3/memories/add"]);
  engine.requests.length = 0;
  assert.deepEqual(await end({ ...config, url: "https://other.invalid", subject: "other" }), []);
  assert.equal(readState(box.dataDir, "s1").wrote, true);
});

test("a multi-turn callback stops at a gap, resumes the confirmed prefix, then advances", async t => {
  const engine = await startFakeEngine({ transport: "fetch" });
  t.after(() => engine.close());
  const { dataDir } = sandbox({ url: engine.url, key: KEY });
  const config = { dataDir, url: engine.url, key: KEY, subject: "alice", consolidateAuto: false, fetchImpl: engine.fetchImpl };
  const { createClient } = await import("../pi/hooks/scripts/lib/everos.js");
  const client = createClient(config);
  const id = "s";
  updateState(dataDir, id, { connKey: connectionKey(config) });
  const tagged = Array.from({ length: 502 }, (_, i) => ({
    entryIndex: i, message: { message_id: "m" + i, sender_id: "alice", role: "user", timestamp: 1700000000000 + i, content: "line " + i },
  }));
  const turns = [
    { turnId: "first", tagged: tagged.slice(0, 501) },
    { turnId: "second", tagged: tagged.slice(501) },
  ];
  const scan = { fileId: "file", turnEnd: new Map([["first", 500], ["second", 501]]) };
  const run = () => writeCapturedTurns(client, {
    hostSessionId: id, cwd: dataDir, transcriptPath: "file", scan, config, debug() {},
    guard: { ok: true, state: readState(dataDir, id), privacyGen: 0, connKey: connectionKey(config) },
  }, turns);
  engine.setFailAdd(body => body.messages[0]?.message_id === "m500" ? "fail" : undefined);
  assert.equal(await run(), 500);
  assert.equal(readState(dataDir, id).lastCommittedEntryIndex, 499);
  engine.setFailAdd(null);
  assert.equal(await run(), 2);
  assert.equal(readState(dataDir, id).lastCommittedTurnId, "second");
  assert.deepEqual(engine.sessions.get(id).turns.map(m => m.message_id), tagged.map(t => t.message.message_id));
});

test("recording lifecycle checks access before workspace recovery and document reads", async t => {
  const scope = { outside_projects: false, project_modes: {} };
  const engine = await startFakeEngine({ transport: "fetch", assistantScope: scope });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const config = { ...loadConfig(box.env), fetchImpl: engine.fetchImpl };
  const { savePublishedDocument } = await import("../codex/hooks/scripts/lib/published-document.js");
  const reads = [];
  async function run(id) {
    await captureTurn({ id, cwd: "/", transcript: "unknown" }, { config, debug() {} }, {
      resolveWorkspace() { reads.push("workspace"); return box.home; },
      async resolveTurn() { reads.push("transcript"); return null; },
    }).catch(error => assert.match(error.message, /Automatic memory is off/));
    await savePublishedDocument({
      config, sessionId: "page-" + id, debug() {}, cwd: box.home,
      readPage() { reads.push("page"); return null; },
    });
  }
  await run("denied");
  assert.deepEqual(reads, []);
  scope.outside_projects = true;
  await run("allowed");
  assert.deepEqual(reads, ["workspace", "transcript", "page"]);
});

test("recording lifecycle refuses revoked scope after reading and before a later close", async t => {
  const scope = { outside_projects: true, project_modes: {} };
  const engine = await startFakeEngine({ transport: "fetch", assistantScope: scope });
  t.after(() => engine.close());
  const { recordLive, finishRecording } = await import("../pi/hooks/scripts/lib/recording.js");
  const box = sandbox({ url: engine.url, key: KEY });
  const config = { ...loadConfig(box.env), fetchImpl: engine.fetchImpl, consolidateAuto: false };
  const opts = { config, hostSessionId: "revoked", cwd: box.home, debug() {} };
  const messages = [{ message_id: "q", sender_id: "alice", role: "user", content: "Hello", timestamp: 1700000000000 }];
  await assert.rejects(recordLive(opts, () => {
    scope.outside_projects = false;
    return { messages, turnId: "q", sessionOpened: true, guard: { ok: true } };
  }), /Automatic memory is off/);
  assert.equal(engine.sessions.size, 0);
  const saved = { ...opts, hostSessionId: "saved" };
  scope.outside_projects = true;
  assert.equal(await recordLive(saved, () => ({ messages, turnId: "q" })), 1);
  scope.outside_projects = false;
  assert.equal(await finishRecording({ ...saved, ending: true }), false);
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 1);
  assert.equal(readState(box.dataDir, "saved").wrote, true);
});

test("recording lifecycle never clears a newer write on a late close response", async t => {
  const engine = await startFakeEngine({ transport: "fetch" });
  t.after(() => engine.close());
  const { finishRecording } = await import("../pi/hooks/scripts/lib/recording.js");
  const box = sandbox({ url: engine.url, key: KEY });
  const config = { ...loadConfig(box.env), fetchImpl: engine.fetchImpl };
  const id = "late";
  const close = () => finishRecording({ config, hostSessionId: id, ending: true });
  updateState(box.dataDir, id, { wrote: true, connKey: connectionKey(config), writeRevision: 1 });
  engine.setFailAdd(body => {
    if (body.end_of_session) updateState(box.dataDir, id, { wrote: true, writeRevision: 2 });
  });
  await close();
  assert.equal(readState(box.dataDir, id).wrote, true);
  engine.setFailAdd(null);
  await close();
  assert.equal(readState(box.dataDir, id).wrote, false);
});

test("recording lifecycle keeps off local when the connection changed", async t => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const config = loadConfig(box.env);
  updateState(box.dataDir, "old-target", {
    connKey: connectionKey({ ...config, subject: "former" }), wrote: true, initialProject: null,
  });
  const result = await runHookScript("hooks/scripts/recall.js", {
    hook_event_name: "UserPromptSubmit", session_id: "old-target", prompt: "/everos:off", cwd: box.home,
  }, box.env);
  assert.equal(result.code, 0);
  assert.equal(readState(box.dataDir, "old-target").upload, false);
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
});

test("a late prompt callback without a transcript cannot use an expired turn authorization", async t => {
  const engine = await startFakeEngine({ transport: "fetch" });
  t.after(() => engine.close());
  const { recordLive } = await import("../cursor/hooks/scripts/lib/recording.js");
  const box = sandbox({ url: engine.url, key: KEY });
  const config = { ...loadConfig(box.env), fetchImpl: engine.fetchImpl };
  const id = "expired";
  const opts = { config, hostSessionId: id, cwd: box.home, debug() {} };
  const connKey = connectionKey(config);
  updateState(box.dataDir, id, { privacyGen: 2, protectHistory: true, connKey });
  let reads = 0;
  const read = () => {
    reads++;
    return {
      turnId: "old",
      messages: [{ message_id: "old", sender_id: "alice", role: "user", content: "retired", timestamp: 1700000000000 }],
    };
  };
  assert.equal(await recordLive({ ...opts, turnId: "old" }, read), 0);
  assert.equal(reads, 0);
  assert.equal(await recordLive(opts, read), 0);
  assert.equal(engine.sessions.size, 0);
  updateState(box.dataDir, id, { turnAuth: { old: { privacyGen: 2, connKey } } });
  assert.equal(await recordLive({ ...opts, turnId: "old" }, read), 1);
});

test("readonly project recalls project + personal memories without opening a session or capturing; off blocks both", async t => {
  const { realpathSync } = await import("node:fs");
  const scope = { outside_projects: true, project_modes: { p: "readonly" } };
  const anchors = {};
  const engine = await startFakeEngine({
    transport: "fetch",
    projects: [{ id: "p", name: "Alpha", access: "member" }],
    anchors,
    assistantScope: scope,
    searchFn: (body) => ({
      items: [{ id: "m1", type: "fact", content: `Project hit for ${body.project_id}`, scope: { kind: "project", id: "p" } }],
      meta: { truncated: null, degraded: [] },
    }),
    profileFn: () => ({ id: "prof1", type: "profile_item", content: "Prefers short answers", data: { profile_kind: "user" } }),
  });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const home = realpathSync(box.home);
  anchors["path=" + home] = "p";
  const config = { ...loadConfig(box.env), fetchImpl: engine.fetchImpl };
  const { recall } = await import("../codex/hooks/scripts/lib/recall.js");
  const { sessionNotice } = await import("../codex/hooks/scripts/lib/notice.js");

  // 1. Readonly project: recall works with project_id + profile, zero POST /sessions, capture blocked.
  const roNotice = await sessionNotice({ session_id: "ro-1", cwd: home }, { config, debug() {} });
  assert.equal(roNotice.on, false);
  assert.match(roNotice.message, /read-only mode|只读模式/);
  const roRecall = await recall(
    { session_id: "ro-1", turn_id: "t1", cwd: home, prompt: "How does authentication work in this project?" },
    { config, debug() {} },
  );
  assert.match(roRecall?.additionalContext ?? "", /Project hit for p/);
  assert.match(roRecall?.additionalContext ?? "", /Prefers short answers/);
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
  let resolvedRo = 0;
  // Turn t1 was already marked denied during readonly recall — captureTurn skips locally without resolving transcript.
  await captureTurn({ id: "ro-1", turn: "t1", cwd: home, transcript: "inactive" }, { config, debug() {} }, { async resolveTurn() { resolvedRo++; return null; } });
  assert.equal(resolvedRo, 0);
  // A fresh session without prior recall denial is rejected directly by automaticDestination.
  await assert.rejects(
    captureTurn({ id: "ro-2", cwd: home, transcript: "inactive" }, { config, debug() {} }, { async resolveTurn() { resolvedRo++; return null; } }),
    /Automatic memory is off/,
  );
  assert.equal(resolvedRo, 0);
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);

  // 2. Project off with outside_projects=true: zero recall and zero capture (never falls back to personal).
  scope.project_modes.p = "off";
  engine.requests.length = 0;
  const offNotice = await sessionNotice({ session_id: "off-1", cwd: home }, { config, debug() {} });
  assert.equal(offNotice.on, false);
  assert.match(offNotice.message, /turned off for this project|自动记忆已关闭/);
  const offRecall = await recall(
    { session_id: "off-1", turn_id: "t1", cwd: home, prompt: "How does authentication work in this project?" },
    { config, debug() {} },
  );
  assert.match(
    offRecall?.additionalContext ?? "",
    /EverOS automatic memory is paused for this conversation\. Do not call EverOS tools unless the user explicitly asks\./,
  );
  assert.equal(engine.only("POST", "/api/v3/memories/search").length, 0);
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);

  // 3. Normal active collab start stays silent on loopback/HTTPS (no noisy status banner).
  scope.project_modes.p = "collab";
  const activeNotice = await sessionNotice({ session_id: "ok-1", cwd: home }, {
    config: { ...config, url: "http://127.0.0.1:8200" }, debug() {},
  });
  assert.equal(activeNotice.on, true);
  assert.equal(activeNotice.message, null);
  assert.match(activeNotice.context ?? "", /<everos_team_rules>/);
});

test("outside_projects=false injects paused prompt hint without extra network requests or search", async t => {
  const { realpathSync } = await import("node:fs");
  const scope = { outside_projects: false, project_modes: {} };
  const engine = await startFakeEngine({
    transport: "fetch",
    projects: [],
    anchors: {},
    assistantScope: scope,
  });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const home = realpathSync(box.home);
  const config = { ...loadConfig(box.env), fetchImpl: engine.fetchImpl };
  const { recall } = await import("../codex/hooks/scripts/lib/recall.js");

  const outRecall = await recall(
    { session_id: "outside-1", turn_id: "t1", cwd: home, prompt: "Summarize my personal notes" },
    { config, debug() {} },
  );
  assert.match(
    outRecall?.additionalContext ?? "",
    /EverOS automatic memory is paused for this conversation\. Do not call EverOS tools unless the user explicitly asks\./,
  );
  assert.equal(engine.only("POST", "/api/v3/memories/search").length, 0);
  assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
});

test("explicit project tools fall back without opening a session when project automatic recording is readonly or off", async t => {
  const { realpathSync } = await import("node:fs");
  const { invokeSessionTool, repairMissingBridgeSession } = await import("../opencode/hooks/scripts/lib/invoke.js");
  for (const mode of ["readonly", "off"]) {
    const scope = { outside_projects: true, project_modes: { p: mode } };
    const mcpCalls = [];
    const engine = await startFakeEngine({
      transport: "fetch",
      projects: [{ id: "p", name: "Alpha", access: "member" }],
      anchors: {},
      assistantScope: scope,
    });
    t.after(() => engine.close());
    const box = sandbox({ url: engine.url, key: KEY });
    const home = realpathSync(box.home);
    const baseFetch = engine.fetchImpl;
    const origFetch = globalThis.fetch;
    const fakeFetch = async (url, init) => {
      if (String(url).endsWith("/mcp")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const args = body?.params?.arguments ?? {};
        mcpCalls.push({ name: body?.params?.name, args });
        if (args.session) {
          return new Response(JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              isError: true,
              content: [{ type: "text", text: JSON.stringify({ code: "not_found", message: "Calling session not found. Refresh the session." }) }],
            },
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `board-${mode}-ok` }] },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return baseFetch(url, init);
    };
    globalThis.fetch = fakeFetch;
    t.after(() => { globalThis.fetch = origFetch; });
    const config = { ...loadConfig(box.env), fetchImpl: fakeFetch };
    const connKey = connectionKey(config);
    const sid = `policy-${mode}`;
    updateState(box.dataDir, sid, {
      upload: true,
      destination: "project",
      boundProject: { id: "p", name: "Alpha" },
      engineSessionId: sid,
      connKey,
    });

    const nativeRes = await invokeSessionTool("board", { project_id: "current" }, {
      config, cwd: home, hostSessionId: sid, primary: true,
    });
    assert.equal(nativeRes.ok, true, `${mode}: ${nativeRes.text}`);
    assert.equal(nativeRes.text, `board-${mode}-ok`);
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 0, `${mode} must never open a recording session`);
    assert.deepEqual(mcpCalls, [
      { name: "board", args: { project_id: "p", session: sid } },
      { name: "board", args: { project_id: "p" } },
    ]);

    const repaired = await repairMissingBridgeSession({
      config,
      tool: "board",
      args: { project_id: "p", session: sid },
      hostSessionId: sid,
      cwd: home,
      expectedPrivacyGen: 0,
    });
    assert.equal(repaired.repaired, true, `${mode} bridge repair should strip nonexistent session`);
    assert.deepEqual(repaired.updatedInput, { project_id: "p" });
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);
  }
});

test("targetPaused recovers when returning to original connection while off, and opened manual project keeps session after off", async t => {
  const { realpathSync } = await import("node:fs");
  const { recall } = await import("../codex/hooks/scripts/lib/recall.js");
  const { sessionNotice } = await import("../codex/hooks/scripts/lib/notice.js");
  const { projectToolInput } = await import("../codex/hooks/scripts/lib/project-tools.js");
  const { readStateDetail } = await import("../codex/hooks/scripts/lib/state.js");
  const engine = await startFakeEngine({
    transport: "fetch",
    projects: [{ id: "p", name: "Alpha", access: "member" }],
    anchors: {},
    assistantScope: { outside_projects: true, project_modes: { p: "collab" } },
  });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const home = realpathSync(box.home);
  const configA = { ...loadConfig(box.env), fetchImpl: engine.fetchImpl };
  const connA = connectionKey(configA);

  // 1. Target switched A -> B (targetPaused), user runs /off on B, then returns to A:
  // sessionNotice and recall clear stale targetPaused locally without turning upload back on.
  const sidSwitch = "switch-off-return";
  updateState(box.dataDir, sidSwitch, {
    upload: false,
    targetPaused: true,
    initialProject: "p",
    destination: "project",
    boundProject: { id: "p", name: "Alpha" },
    connKey: connA,
  });
  const noticeBack = await sessionNotice({ session_id: sidSwitch, cwd: home }, { config: configA, debug() {} });
  assert.equal(noticeBack.on, false);
  assert.equal(readStateDetail(box.dataDir, sidSwitch).state.targetPaused, undefined);
  assert.equal(readStateDetail(box.dataDir, sidSwitch).state.upload, false);

  // Same recovery path via recall() alone when SessionStart didn't run.
  const sidRecallBack = "switch-off-return-recall";
  updateState(box.dataDir, sidRecallBack, {
    upload: false,
    targetPaused: true,
    initialProject: "p",
    destination: "project",
    boundProject: { id: "p", name: "Alpha" },
    connKey: connA,
  });
  const recallBack = await recall(
    { session_id: sidRecallBack, turn_id: "t1", cwd: home, prompt: "ordinary prompt" },
    { config: configA, debug() {} },
  );
  assert.match(recallBack?.additionalContext ?? "", /EverOS automatic memory is off/);
  assert.equal(readStateDetail(box.dataDir, sidRecallBack).state.targetPaused, undefined);

  // 2. Manual project opened via recall (without addMessages) persists opened=true and retains session after /off.
  const sidManual = "manual-opened-off";
  updateState(box.dataDir, sidManual, {
    upload: true,
    destination: "project",
    boundProject: { id: "p", name: "Alpha" },
    engineSessionId: sidManual,
    connKey: connA,
  });
  await recall(
    { session_id: sidManual, turn_id: "t1", cwd: home, prompt: "What decisions were made in Alpha?" },
    { config: configA, debug() {} },
  );
  assert.equal(readStateDetail(box.dataDir, sidManual).state.opened, true);
  assert.equal(readStateDetail(box.dataDir, sidManual).state.wrote, false);
  updateState(box.dataDir, sidManual, { upload: false });
  const scoped = projectToolInput("board", { project_id: "current" }, sidManual, configA);
  assert.equal(scoped.updatedInput?.project_id, "p");
  assert.equal(scoped.updatedInput?.session, sidManual);

  // 3. Manual project opened via writeTurn (automatic capture) whose addMessages fails with 503
  // still persists opened=true in shared ensureSessionDetail and retains session after /off.
  const { writeTurn } = await import("../codex/hooks/scripts/lib/session.js");
  const { createClient } = await import("../codex/hooks/scripts/lib/everos.js");
  const sidCapture = "manual-capture-opened-503";
  updateState(box.dataDir, sidCapture, {
    upload: true,
    destination: "project",
    boundProject: { id: "p", name: "Alpha" },
    engineSessionId: sidCapture,
    connKey: connA,
  });
  engine.setFailAdd(() => "fail");
  const writtenOn503 = await writeTurn(createClient(configA), {
    hostSessionId: sidCapture,
    dataDir: box.dataDir,
    cwd: home,
    messages: [{ message_id: "m1", sender_id: "alice", role: "user", content: "hello", timestamp: 1700000000000 }],
    debug() {},
  });
  engine.setFailAdd(null);
  assert.equal(writtenOn503, 0);
  assert.equal(readStateDetail(box.dataDir, sidCapture).state.opened, true);
  assert.equal(readStateDetail(box.dataDir, sidCapture).state.wrote, false);
  updateState(box.dataDir, sidCapture, { upload: false });
  const scopedCapture = projectToolInput("board", { project_id: "current" }, sidCapture, configA);
  assert.equal(scopedCapture.updatedInput?.project_id, "p");
  assert.equal(scopedCapture.updatedInput?.session, sidCapture);

  // 4. Purged remote session while upload=false: both native invokeSessionTool and stdio
  // repairMissingBridgeSession retry once without the dead session ID, keep pinned project_id,
  // and NEVER open a new recording session.
  const { invokeSessionTool, repairMissingBridgeSession } = await import("../pi/hooks/scripts/lib/invoke.js");
  const mcpCalls = [];
  const sessionOpens = [];
  const origFetch = globalThis.fetch;
  const purgeFetch = async (url, init) => {
    const target = String(url);
    if (target.endsWith("/api/v3/sessions")) {
      sessionOpens.push(target);
      return new Response(JSON.stringify({ data: { id: "unexpected" } }), { status: 201 });
    }
    if (target.endsWith("/mcp")) {
      const body = JSON.parse(init.body);
      mcpCalls.push(body.params?.arguments ?? {});
      if (body.params?.arguments?.session) {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ code: "not_found", message: "Calling session not found. Refresh the session." }) }],
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { isError: false, content: [{ type: "text", text: JSON.stringify({ ok: true, items: [] }) }] },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return engine.fetchImpl(url, init);
  };
  globalThis.fetch = purgeFetch;
  t.after(() => { globalThis.fetch = origFetch; });
  const purgeConfig = { ...configA, fetchImpl: purgeFetch };
  const sidPurged = "purged-while-off";
  updateState(box.dataDir, sidPurged, {
    upload: false,
    opened: true,
    destination: "project",
    boundProject: { id: "p", name: "Alpha" },
    engineSessionId: sidPurged,
    connKey: connectionKey(purgeConfig),
  });
  const nativeRes = await invokeSessionTool("board", { project_id: "current" }, {
    config: purgeConfig, cwd: home, hostSessionId: sidPurged, primary: true,
  });
  assert.equal(nativeRes.ok, true, nativeRes.text);
  assert.equal(mcpCalls.length, 2);
  assert.equal(mcpCalls[0].session, sidPurged);
  assert.equal(mcpCalls[1].session, undefined);
  assert.equal(mcpCalls[1].project_id, "p");
  assert.equal(sessionOpens.length, 0);

  const bridgeRepair = await repairMissingBridgeSession({
    config: purgeConfig,
    tool: "board",
    args: { project_id: "p", session: sidPurged },
    hostSessionId: sidPurged,
    cwd: home,
    expectedPrivacyGen: readStateDetail(box.dataDir, sidPurged).state.privacyGen ?? 0,
  });
  assert.equal(bridgeRepair.repaired, true);
  assert.deepEqual(bridgeRepair.updatedInput, { project_id: "p" });
  assert.equal(sessionOpens.length, 0);
});
