import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { readState, updateState } from "../hooks/scripts/lib/state.js";

import { appendJsonl } from "./helpers/agent-fixtures.js";

const RECALL = "hooks/scripts/recall.js";
const CAPTURE = "hooks/scripts/capture.js";
const FLUSH = "hooks/scripts/flush.js";

function claudeTurn(file, promptId, userText, assistantText, baseMs) {
  appendJsonl(file, {
    type: "user",
    uuid: `${promptId}-u`,
    isSidechain: false,
    promptId,
    promptSource: "typed",
    timestamp: new Date(baseMs).toISOString(),
    message: { role: "user", content: userText },
  });
  appendJsonl(file, {
    type: "assistant",
    uuid: `${promptId}-a`,
    isSidechain: false,
    requestId: `${promptId}-req`,
    timestamp: new Date(baseMs + 500).toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: assistantText }] },
  });
}

function claudeCompaction(file, uuid, summary, tsMs) {
  appendJsonl(file, {
    type: "system",
    subtype: "compact_boundary",
    uuid,
    isSidechain: false,
    timestamp: new Date(tsMs).toISOString(),
    compactMetadata: { trigger: "auto" },
  });
  if (summary !== null) {
    appendJsonl(file, {
      type: "user",
      uuid: `${uuid}-sum`,
      isSidechain: false,
      isCompactSummary: true,
      timestamp: new Date(tsMs + 100).toISOString(),
      message: { role: "user", content: summary },
    });
  }
}

test("privacy canary: off -> private turn & compaction -> on -> recall/capture never leaks canary; sync avoids 409", async () => {
  const CANARY = "CANARY_TOP_SECRET_991188";
  const dir = tempDir();
  const transcript = path.join(dir, "claude.jsonl");
  fs.writeFileSync(transcript, "");
  const queries = [];

  const engine = await startFakeEngine({
    searchFn: (body) => {
      queries.push(body);
      return {
        items: [{
          id: "c-1",
          type: "constraint",
          content: "Keep responses concise.",
          source: { at: "2026-12-09T09:00:00Z" },
          why: { route: "constraint", rank: 1 },
        }],
        truncated: null,
        degraded: [],
      };
    },
  });
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const t0 = Date.UTC(2026, 11, 9, 10, 0, 0);

  try {
    // Turn 1 (upload on): recall populates ledger, Stop captures Turn 1.
    claudeTurn(transcript, "p1", "initial public turn question", "initial public reply", t0);
    await runHookScript(RECALL, { session_id: "s-priv", prompt: "initial public turn question", cwd: dir, transcript_path: transcript }, box.env);
    await runHookScript(CAPTURE, { session_id: "s-priv", prompt_id: "p1", cwd: dir, transcript_path: transcript }, box.env);
    assert.deepEqual(readState(box.dataDir, "s-priv").ledger?.constraints, ["c-1"]);

    // /off -> private Turn 2 with CANARY + compaction summarizing CANARY -> /on.
    const offOut = await runHookScript(RECALL, { session_id: "s-priv", prompt: "/everos:off", cwd: dir, transcript_path: transcript }, box.env);
    assert.match(offOut.json.stopReason, /upload is off/);
    claudeTurn(transcript, "p2-priv", `secret prompt ${CANARY}`, `secret answer ${CANARY}`, t0 + 10_000);
    claudeCompaction(transcript, "cmp-1", `Summary quoting ${CANARY}`, t0 + 20_000);
    await runHookScript(RECALL, { session_id: "s-priv", prompt: "/everos:on", cwd: dir, transcript_path: transcript }, box.env);

    // Turn 3 after /on: recall observes cmp-1 (resets ledger), before must NOT contain CANARY.
    claudeTurn(transcript, "p3", "resumed public question", "resumed public answer", t0 + 30_000);
    await runHookScript(RECALL, { session_id: "s-priv", prompt: "resumed public question", cwd: dir, transcript_path: transcript }, box.env);
    const q3 = JSON.parse(queries.at(-1).query);
    assert.equal(q3.compactions, 1);
    assert.deepEqual(q3.before, [], "before starts clean after /on");
    assert.ok(!queries.at(-1).query.includes(CANARY), "CANARY must never enter before");

    // Turn 3 Stop: submits cmp-1 BEFORE p3 with EMPTY content (hadOffGap protects against summary echo!).
    await runHookScript(CAPTURE, { session_id: "s-priv", prompt_id: "p3", cwd: dir, transcript_path: transcript }, box.env);
    const turns = engine.sessions.get("s-priv").turns;
    assert.ok(!JSON.stringify(turns).includes(CANARY), "CANARY must never enter capture or compaction summary");
    const cmpTurn = turns.find((m) => m.role === "compaction");
    assert.ok(cmpTurn && cmpTurn.message_id === "compaction:cmp-1" && cmpTurn.content === "");
    assert.ok(cmpTurn.seq < turns.find((m) => m.content === "resumed public question").seq);

    const previous = queries.length;
    // Turn 4 short follow-up: allowedTurns has p3 only -> before contains p3 (no CANARY!), compactions = 1.
    await runHookScript(RECALL, { session_id: "s-priv", prompt: "continue", cwd: dir, transcript_path: transcript }, box.env);
    assert.equal(queries.length, previous, "bare continue should not search");
    await runHookScript(RECALL, { session_id: "s-priv", prompt: "why?", cwd: dir, transcript_path: transcript }, box.env);
    const q4 = JSON.parse(queries.at(-1).query);
    assert.equal(q4.compactions, 1);
    assert.deepEqual(q4.before, [["user", "resumed public question"], ["agent", "resumed public answer"]]);
    assert.ok(!queries.at(-1).query.includes(CANARY));

    // Explicit /sync: backfills p2-priv without re-sending compaction:cmp-1 (no 409 conflict!).
    const syncOut = await runHookScript(RECALL, { session_id: "s-priv", prompt: "/everos:sync", cwd: dir, transcript_path: transcript }, box.env);
    assert.match(syncOut.json.stopReason, /synced/);
    assert.ok(engine.sessions.get("s-priv").turns.some((m) => m.content.includes(CANARY)), "explicit sync authorizes backfill");
    assert.equal(engine.sessions.get("s-priv").turns.filter((m) => m.role === "compaction").length, 1);
    assert.equal(readState(box.dataDir, "s-priv").hadOffGap, undefined);
  } finally {
    await engine.close();
  }
});

test("append-only safety: historical compaction before committed turns is never appended to tail, never clears ledger, and a deleted session cannot be backfilled by sync", async () => {
  const dir = tempDir();
  const transcript = path.join(dir, "hist.jsonl");
  fs.writeFileSync(transcript, "");
  const t0 = Date.UTC(2026, 11, 9, 11, 0, 0);
  const queries = [];

  claudeTurn(transcript, "p1", "first turn text", "first reply text", t0);
  claudeCompaction(transcript, "cmp-old", "Old compaction summary", t0 + 10_000);
  claudeTurn(transcript, "p2", "second turn text", "second reply text", t0 + 20_000);

  const engine = await startFakeEngine({
    searchFn: (body) => {
      queries.push(body);
      return { items: [], truncated: null, degraded: [] };
    },
  });
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

  try {
    // Seed engine & local state as if p1 and p2 were already committed without cmp-old.
    await engine.fetchImpl(`${engine.url}/api/v3/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "s-hist", agent: { name: "claude-code" }, mode: "work" }),
    });
    await engine.fetchImpl(`${engine.url}/api/v3/memories/add`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({
        session_id: "s-hist",
        end_of_session: false,
        messages: [
          { message_id: "user:p1-u", sender_id: "alice", role: "user", timestamp: t0, content: "first turn text" },
          { message_id: "assistant:p1-a", sender_id: "claude-code", role: "assistant", timestamp: t0 + 500, content: "first reply text" },
          { message_id: "user:p2-u", sender_id: "alice", role: "user", timestamp: t0 + 20_000, content: "second turn text" },
          { message_id: "assistant:p2-a", sender_id: "claude-code", role: "assistant", timestamp: t0 + 20_500, content: "second reply text" },
        ],
      }),
    });
    updateState(box.dataDir, "s-hist", {
      wrote: true,
      hasEngineTurns: true,
      lastCommittedTurnId: "p2",
      allowedTurns: ["p2"],
      allowedTurnsPath: transcript,
      ledger: { tasks: [], lines: [], states: ["s-keep"], constraints: [], experiences: [] },
    });

    // Recall & sync on existing session must NOT append cmp-old to tail, must NOT clear ledger, and compactions stays 0.
    await runHookScript(RECALL, { session_id: "s-hist", prompt: "check existing session state", cwd: dir, transcript_path: transcript }, box.env);
    assert.deepEqual(readState(box.dataDir, "s-hist").ledger?.states, ["s-keep"]);
    assert.equal(JSON.parse(queries.at(-1).query).compactions, 0);

    await runHookScript(RECALL, { session_id: "s-hist", prompt: "/everos:sync", cwd: dir, transcript_path: transcript }, box.env);
    assert.equal(engine.sessions.get("s-hist").turns.filter((m) => m.role === "compaction").length, 0, "old compaction must not be appended after p2");
    assert.deepEqual(readState(box.dataDir, "s-hist").ledger?.states, ["s-keep"], "active ledger preserved");
    await runHookScript(RECALL, { session_id: "s-hist", prompt: "after sync query check", cwd: dir, transcript_path: transcript }, box.env);
    assert.equal(JSON.parse(queries.at(-1).query).compactions, 0, "compactions never permanently inflated by unsubmitted history");

    // An explicit deletion is not a new empty session. A sync must not restore its contents.
    await engine.fetchImpl(`${engine.url}/api/v3/purge`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "s-hist" }),
    });
    const freshSync = await runHookScript(RECALL, { session_id: "s-hist", prompt: "/everos:sync", cwd: dir, transcript_path: transcript }, box.env);
    assert.match(freshSync.json.stopReason, /deleted.*select.*confirm/i);
    assert.equal(engine.sessions.has("s-hist-r2"), false);
    // A genuinely new, undeleted session still replays in chronological order.
    const fresh = await runHookScript(RECALL, { session_id: "fresh", prompt: "/everos:sync", cwd: dir, transcript_path: transcript }, box.env);
    assert.match(fresh.json.stopReason, /synced 5 of 5/);
    const replayed = engine.sessions.get("fresh").turns;
    assert.deepEqual(replayed.map((m) => m.role), ["user", "assistant", "compaction", "user", "assistant"]);
    assert.equal(replayed[2].content, "Old compaction summary");
    await runHookScript(RECALL, { session_id: "fresh", prompt: "query after fresh replay", cwd: dir, transcript_path: transcript }, box.env);
    assert.equal(JSON.parse(queries.at(-1).query).compactions, 1);
  } finally {
    await engine.close();
  }
});

test("PreCompact replay without actual compaction preserves ledger; late Claude summary causes no 409", async () => {
  const dir = tempDir();
  const transcript = path.join(dir, "late.jsonl");
  fs.writeFileSync(transcript, "");
  const t0 = Date.UTC(2026, 11, 9, 12, 0, 0);

  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

  try {
    claudeTurn(transcript, "p1", "turn one prompt", "turn one answer", t0);
    await runHookScript(CAPTURE, { session_id: "s-late", prompt_id: "p1", cwd: dir, transcript_path: transcript }, box.env);
    updateState(box.dataDir, "s-late", {
      ledger: { tasks: [], lines: [], states: ["s-keep"], constraints: [], experiences: [] },
    });

    // PreCompact fires twice without an actual compact_boundary on disk: only seals, never clears ledger.
    await runHookScript(FLUSH, { session_id: "s-late", hook_event_name: "PreCompact", cwd: dir }, box.env);
    await runHookScript(FLUSH, { session_id: "s-late", hook_event_name: "PreCompact", cwd: dir }, box.env);
    assert.deepEqual(readState(box.dataDir, "s-late").ledger?.states, ["s-keep"]);

    // Boundary arrives BEFORE summary flushes -> Stop submits empty compaction:cmp-late.
    claudeCompaction(transcript, "cmp-late", null, t0 + 5_000);
    claudeTurn(transcript, "p2", "turn two prompt", "turn two answer", t0 + 10_000);
    await runHookScript(CAPTURE, { session_id: "s-late", prompt_id: "p2", cwd: dir, transcript_path: transcript }, box.env);
    assert.equal(engine.sessions.get("s-late").turns.find((m) => m.message_id === "compaction:cmp-late").content, "");

    // Late summary arrives on disk -> re-fired Stop and /sync must NOT 409!
    appendJsonl(transcript, {
      type: "user",
      uuid: "cmp-late-sum",
      isSidechain: false,
      isCompactSummary: true,
      timestamp: new Date(t0 + 5_100).toISOString(),
      message: { role: "user", content: "Late arriving summary text" },
    });
    const retryStop = await runHookScript(CAPTURE, { session_id: "s-late", prompt_id: "p2", cwd: dir, transcript_path: transcript }, box.env);
    assert.equal(retryStop.code, 0);
    const syncRes = await runHookScript(RECALL, { session_id: "s-late", prompt: "/everos:sync", cwd: dir, transcript_path: transcript }, box.env);
    assert.match(syncRes.json.stopReason, /synced/);
    assert.doesNotMatch(syncRes.json.stopReason, /failed|409/);
  } finally {
    await engine.close();
  }
});

test("410 rotation preserves local frontier so ordinary Stop never re-uploads pre-purge compaction summaries", async () => {
  const dir = tempDir();
  const transcript = path.join(dir, "rot410.jsonl");
  fs.writeFileSync(transcript, "");
  const t0 = Date.UTC(2026, 11, 9, 13, 0, 0);

  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

  try {
    claudeTurn(transcript, "p1", "OLD secret prompt", "OLD secret answer", t0);
    await runHookScript(CAPTURE, { session_id: "s-rot", prompt_id: "p1", cwd: dir, transcript_path: transcript }, box.env);
    claudeCompaction(transcript, "cmp-old", "OLD summary containing purged secret", t0 + 5_000);
    claudeTurn(transcript, "p2", "next prompt", "next answer", t0 + 10_000);
    await runHookScript(CAPTURE, { session_id: "s-rot", prompt_id: "p2", cwd: dir, transcript_path: transcript }, box.env);
    assert.ok(engine.sessions.get("s-rot").turns.some((m) => m.content === "OLD summary containing purged secret"));

    // Purge s-rot -> 410 rotates to s-rot-r2.
    await engine.fetchImpl(`${engine.url}/api/v3/purge`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "s-rot" }),
    });
    await runHookScript(RECALL, { session_id: "s-rot", prompt: "Please explain how the new interface works", cwd: dir, transcript_path: transcript }, box.env);
    assert.equal(readState(box.dataDir, "s-rot").engineSessionId, "s-rot-r2");

    // Ordinary Stop on p3 must upload ONLY p3, NEVER cmp-old!
    claudeTurn(transcript, "p3", "fresh prompt", "fresh answer", t0 + 20_000);
    await runHookScript(CAPTURE, { session_id: "s-rot", prompt_id: "p3", cwd: dir, transcript_path: transcript }, box.env);
    const turns = engine.sessions.get("s-rot-r2").turns;
    assert.deepEqual(turns.map((m) => [m.role, m.content]), [
      ["user", "fresh prompt"],
      ["assistant", "fresh answer"],
    ]);
  } finally {
    await engine.close();
  }
});

test("compaction summary generated after a memory cleanup turn is redacted to empty", async () => {
  const dir = tempDir();
  const transcript = path.join(dir, "cleanup-comp.jsonl");
  fs.writeFileSync(transcript, "");
  const t0 = Date.UTC(2026, 11, 9, 14, 0, 0);

  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

  try {
    claudeTurn(transcript, "p1", "initial work", "initial answer", t0);
    await runHookScript(CAPTURE, { session_id: "s-cc", prompt_id: "p1", cwd: dir, transcript_path: transcript }, box.env);

    // Cleanup turn calling memory_purge -> omitted from capture.
    appendJsonl(transcript, {
      type: "user",
      uuid: "u-clean",
      promptId: "p-clean",
      isSidechain: false,
      timestamp: new Date(t0 + 5_000).toISOString(),
      message: { role: "user", content: "Delete OLD secret" },
    });
    appendJsonl(transcript, {
      type: "assistant",
      uuid: "a-clean",
      promptId: "p-clean",
      isSidechain: false,
      timestamp: new Date(t0 + 6_000).toISOString(),
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tc-purge", name: "mcp__everos__memory_purge", input: { confirm: true } },
          { type: "text", text: "Purged OLD secret." },
        ],
      },
    });
    await runHookScript(CAPTURE, { session_id: "s-cc", prompt_id: "p-clean", cwd: dir, transcript_path: transcript }, box.env);

    // Host compacts the conversation summarizing the cleanup turn.
    claudeCompaction(transcript, "cmp-after-clean", "User requested deletion of OLD secret", t0 + 10_000);
    claudeTurn(transcript, "p3", "continue work", "done", t0 + 15_000);
    await runHookScript(CAPTURE, { session_id: "s-cc", prompt_id: "p3", cwd: dir, transcript_path: transcript }, box.env);

    const turns = engine.sessions.get("s-cc").turns;
    assert.ok(turns.every((m) => !String(m.content || "").includes("OLD secret")));
    const comp = turns.find((m) => m.role === "compaction");
    assert.ok(comp && comp.content === "");
  } finally {
    await engine.close();
  }
});

test("mid-turn compaction BEFORE memory_purge omits cleanup turn and redacts compaction summary in Stop and sync", async () => {
  const SECRET = "ORIGINAL_903";
  const dir = tempDir();
  const transcript = path.join(dir, "mid-cleanup.jsonl");
  fs.writeFileSync(transcript, "");
  const t0 = Date.UTC(2026, 11, 9, 15, 0, 0);

  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

  try {
    claudeTurn(transcript, "p1", "initial public work", "SAVE_OK", t0);
    await runHookScript(CAPTURE, { session_id: "s-mid-clean", prompt_id: "p1", cwd: dir, transcript_path: transcript }, box.env);

    // Cleanup turn p2 compacts BEFORE tool_use: memory_purge lands.
    appendJsonl(transcript, {
      type: "user",
      uuid: "u-p2",
      promptId: "p2",
      promptSource: "typed",
      isSidechain: false,
      timestamp: new Date(t0 + 5_000).toISOString(),
      message: { role: "user", content: `erase ${SECRET}` },
    });
    claudeCompaction(transcript, "cmp-before-tool", `User wants ${SECRET} erased`, t0 + 6_000);
    appendJsonl(transcript, {
      type: "assistant",
      uuid: "a-p2-call",
      isSidechain: false,
      timestamp: new Date(t0 + 7_000).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tc-purge", name: "mcp__everos__memory_purge", input: { dry_run: false } }],
      },
    });
    appendJsonl(transcript, {
      type: "assistant",
      uuid: "a-p2-reply",
      isSidechain: false,
      timestamp: new Date(t0 + 8_000).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: `erased ${SECRET}` }] },
    });
    await runHookScript(CAPTURE, { session_id: "s-mid-clean", prompt_id: "p2", cwd: dir, transcript_path: transcript }, box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 1, "cleanup turn p2 must post nothing");

    claudeTurn(transcript, "p3", "KEEP_TAIL", "TAIL_ANSWER", t0 + 15_000);
    await runHookScript(CAPTURE, { session_id: "s-mid-clean", prompt_id: "p3", cwd: dir, transcript_path: transcript }, box.env);

    const turns = engine.sessions.get("s-mid-clean").turns;
    assert.ok(!JSON.stringify(turns).includes(SECRET), "SECRET must never leak via mid-turn compaction summary");
    const comp = turns.find((m) => m.role === "compaction");
    assert.ok(comp && comp.message_id === "compaction:cmp-before-tool" && comp.content === "");
    assert.deepEqual(turns.slice(-2).map((m) => m.content), ["KEEP_TAIL", "TAIL_ANSWER"]);

    const syncOut = await runHookScript(RECALL, { session_id: "s-mid-clean", prompt: "/everos:sync", cwd: dir, transcript_path: transcript }, box.env);
    assert.match(syncOut.json.stopReason, /synced/);
    assert.ok(!JSON.stringify(engine.sessions.get("s-mid-clean").turns).includes(SECRET));
  } finally {
    await engine.close();
  }
});

test("410 during Stop redacts prior summaries for confirmed destinations and pauses without local state", async () => {
  const SECRET = "ORIGINAL_903";
  const t0 = Date.UTC(2026, 11, 9, 16, 0, 0);
  const engine = await startFakeEngine();

  try {
    for (const mode of ["afterGone", "restartGone"]) {
      const dir = tempDir();
      const transcript = path.join(dir, `${mode}.jsonl`);
      fs.writeFileSync(transcript, "");
      const box1 = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

      claudeTurn(transcript, "p1", SECRET, "SAVE_OK", t0);
      await runHookScript(CAPTURE, { session_id: mode, prompt_id: "p1", cwd: dir, transcript_path: transcript }, box1.env);
      assert.deepEqual(engine.sessions.get(mode).turns.map((m) => m.content), [SECRET, "SAVE_OK"]);

      // Server purges the session -> leaves 410 tombstone.
      await engine.fetchImpl(`${engine.url}/api/v3/purge`, {
        method: "POST",
        headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ id: mode }),
      });

      // Compaction summarizing SECRET occurs, followed by new turn p3, with Stop firing directly (no prior recall).
      claudeCompaction(transcript, `cmp-${mode}`, `Project code is ${SECRET}`, t0 + 5_000);
      claudeTurn(transcript, "p3", "KEEP_TAIL", "TAIL_ANSWER", t0 + 10_000);

      const box3 = mode === "restartGone"
        ? sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } })
        : box1;
      await runHookScript(CAPTURE, { session_id: mode, prompt_id: "p3", cwd: dir, transcript_path: transcript }, box3.env);

      if (mode === "restartGone") {
        assert.equal(engine.sessions.has(`${mode}-r2`), false);
        assert.equal(engine.only("POST", "/api/v3/memories/add")
          .filter(r => r.body.session_id === `${mode}-r2`).length, 0);
        continue;
      }
      const rotated = engine.sessions.get(`${mode}-r2`).turns;
      assert.ok(!JSON.stringify(rotated).includes(SECRET), `${mode}: pre-410 compaction summary must never leak into -r2`);
      assert.deepEqual(rotated.slice(-2).map((m) => m.content), ["KEEP_TAIL", "TAIL_ANSWER"]);
      const comp = rotated.find((m) => m.role === "compaction");
      assert.ok(comp && comp.content === "", `${mode}: compaction boundary kept with empty content`);
    }
  } finally {
    await engine.close();
  }
});

test("410 rotation blocks re-upload of pre-410 committed turn on duplicate/fallback Stop while allowing fresh post-410 turn", async () => {
  const RED_SECRET = "CLAUDE_PRE_410_DELETED_SECRET";
  const GREEN_FRESH = "CLAUDE_POST_410_FRESH_TURN";
  const t0 = Date.UTC(2026, 11, 18, 8, 0, 0);
  const engine = await startFakeEngine();

  try {
    // Scenario A: Turn 2 recall rotates S1 -> S1-r2 BEFORE Stop; fallback Stop without prompt_id reads Turn 1.
    {
      const sid = "cc-410-recall-first";
      const dir = tempDir();
      const transcript = path.join(dir, "recall-first.jsonl");
      fs.writeFileSync(transcript, "");
      const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

      claudeTurn(transcript, "p1", RED_SECRET, "Old answer", t0);
      const firstStop = await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p1", cwd: dir, transcript_path: transcript }, box.env);
      assert.equal(firstStop.code, 0);
      assert.ok(engine.sessions.has(sid));
      // Realistic Claude Code trailing metadata lines appended after Stop returns (push scan.turnEnd past assistant entryIndex).
      appendJsonl(transcript, { type: "system", subtype: "stop_hook_summary", uuid: "p1-shs", timestamp: new Date(t0 + 1_000).toISOString() });
      appendJsonl(transcript, { type: "system", subtype: "turn_duration", uuid: "p1-td", durationMs: 900, timestamp: new Date(t0 + 1_100).toISOString() });
      appendJsonl(transcript, { type: "last-prompt", lastPrompt: RED_SECRET, sessionId: sid });

      // Purge S1 on server -> leaves 410 tombstone.
      const purgeRes = await engine.fetchImpl(`${engine.url}/api/v3/purge`, {
        method: "POST",
        headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ id: sid }),
      });
      assert.equal(purgeRes.status, 200);

      // Turn 2 recall rotates local engineSessionId to S1-r2 before Turn 2 flushes to disk.
      const recallRes = await runHookScript(RECALL, { session_id: sid, prompt_id: "p2", prompt: GREEN_FRESH, cwd: dir, transcript_path: transcript }, box.env);
      assert.equal(recallRes.code, 0);
      assert.equal(readState(box.dataDir, sid).engineSessionId, `${sid}-r2`);

      const addsBefore = engine.only("POST", "/api/v3/memories/add").length;
      // Fallback Stop with missing prompt_id reads last disk turn (p1) despite trailing metadata lines.
      const fallbackStop = await runHookScript(CAPTURE, { session_id: sid, cwd: dir, transcript_path: transcript }, box.env);
      assert.equal(fallbackStop.code, 0);
      const addsAfterFallback = engine.only("POST", "/api/v3/memories/add").slice(addsBefore);
      assert.equal(addsAfterFallback.length, 0, "pre-410 committed turn must not resurrect into -r2");

      // GREEN: Once fresh Turn 2 flushes to disk, capture uploads it cleanly into -r2.
      claudeTurn(transcript, "p2", GREEN_FRESH, "Fresh answer", t0 + 5_000);
      const freshStop = await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p2", cwd: dir, transcript_path: transcript }, box.env);
      assert.equal(freshStop.code, 0);
      const r2Turns = engine.sessions.get(`${sid}-r2`)?.turns ?? [];
      assert.ok(JSON.stringify(r2Turns).includes(GREEN_FRESH), "fresh post-410 turn must upload to -r2");
      assert.ok(!JSON.stringify(r2Turns).includes(RED_SECRET), "deleted pre-410 turn must remain absent from -r2");
    }

    // Scenario B: Duplicate Stop on p1 runs directly (no prior recall); ensureSessionDetail itself rotates S1 -> S1-r2.
    {
      const sid = "cc-410-direct-dup-stop";
      const dir = tempDir();
      const transcript = path.join(dir, "direct-dup.jsonl");
      fs.writeFileSync(transcript, "");
      const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

      claudeTurn(transcript, "p1", RED_SECRET, "Old answer", t0);
      const firstStop = await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p1", cwd: dir, transcript_path: transcript }, box.env);
      assert.equal(firstStop.code, 0);
      appendJsonl(transcript, { type: "system", subtype: "stop_hook_summary", uuid: "p1-shs-b", timestamp: new Date(t0 + 1_000).toISOString() });
      const purgeRes = await engine.fetchImpl(`${engine.url}/api/v3/purge`, {
        method: "POST",
        headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ id: sid }),
      });
      assert.equal(purgeRes.status, 200);

      const addsBefore = engine.only("POST", "/api/v3/memories/add").length;
      const dupStop = await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p1", cwd: dir, transcript_path: transcript }, box.env);
      assert.equal(dupStop.code, 0);
      assert.equal(readState(box.dataDir, sid).engineSessionId, `${sid}-r2`);
      const addsAfterDup = engine.only("POST", "/api/v3/memories/add").slice(addsBefore);
      assert.equal(addsAfterDup.length, 0, "duplicate Stop rotating on 410 must not re-upload pre-410 turn");
    }
  } finally {
    await engine.close();
  }
});
