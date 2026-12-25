import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { compactionCountForEngine, recordCommittedCompactions } from "../hooks/scripts/lib/compaction.js";
import { recall } from "../hooks/scripts/lib/recall.js";
import { readState, updateState, writeState } from "../hooks/scripts/lib/state.js";
import { readAllMessages, readConversationBefore, scanCompactionsIncremental } from "../hooks/scripts/lib/transcript.js";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { appendJsonl, assistantLine, userLine, compactBoundary, amItem } from "./helpers/agent-fixtures.js";

const RECALL = "hooks/scripts/recall.js";
const CAPTURE = "hooks/scripts/capture.js";

test("Claude mid-turn compaction preserves [user, compaction, assistant] in both Stop and sync and keeps post-compaction reply in before", async () => {
  const engineStop = await startFakeEngine();
  const engineSync = await startFakeEngine();
  const boxStop = sandbox({ url: engineStop.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const boxSync = sandbox({ url: engineSync.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const transcript = path.join(boxStop.home, "mid-turn.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 11, 0, 0);

  appendJsonl(transcript, userLine("u1", "p1", "refactor the queue worker", t0));
  appendJsonl(transcript, compactBoundary("cmp-mid-1", t0 + 500));
  appendJsonl(transcript, assistantLine("a1", null, "Finished refactoring the queue worker.", t0 + 1000));

  try {
    await runHookScript(CAPTURE, { session_id: "mid-1", prompt_id: "p1", cwd: boxStop.home, transcript_path: transcript }, boxStop.env);
    await runHookScript(RECALL, { session_id: "mid-1", prompt: "/everos:sync", cwd: boxSync.home, transcript_path: transcript }, boxSync.env);

    const stopTurns = engineStop.sessions.get("mid-1").turns;
    const syncTurns = engineSync.sessions.get("mid-1").turns;
    assert.deepEqual(stopTurns.map((m) => m.role), ["user", "compaction", "assistant"]);
    assert.deepEqual(
      stopTurns.map((m) => [m.message_id, m.role, m.content]),
      syncTurns.map((m) => [m.message_id, m.role, m.content]),
      "Stop and /sync must produce the exact same sequence and ids",
    );

    const all = await readAllMessages(transcript, { userId: "alice", agentId: "claude-code" });
    assert.deepEqual(all.map((m) => m.role), ["user", "compaction", "assistant"]);

    // Post-compaction assistant reply of p1 survives into `before`!
    const before = await readConversationBefore(transcript, { allowedTurns: ["p1"] });
    assert.deepEqual(before, [["agent", "Finished refactoring the queue worker."]]);
  } finally {
    await engineStop.close();
    await engineSync.close();
  }
});

test("compaction first discovered by /sync or Stop clears local ledger so constraints restore next turn", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "sync-clears-ledger";
  const transcript = path.join(box.home, "clears.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 13, 0, 0);

  const constraintItems = [
    amItem("ctx-1", "constraint_context", "context", "CI"),
    amItem("c-1", "constraint", "constraint", "Never skip unit tests before merge", { version: 1 }),
  ];
  engine.setSearch(() => ({ items: constraintItems, truncated: null, degraded: [] }));

  appendJsonl(transcript, userLine("u1", "p1", "check merge checklist", t0));
  appendJsonl(transcript, assistantLine("a1", "p1", "checked", t0 + 100));

  try {
    const r1 = await runHookScript(
      RECALL,
      { session_id: sid, prompt_id: "p1", prompt: "check merge checklist", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    assert.ok(r1.json?.hookSpecificOutput?.additionalContext?.includes("Never skip unit tests"));
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p1", cwd: box.home, transcript_path: transcript }, box.env);

    // Compaction occurs, then user runs /sync BEFORE any recall!
    appendJsonl(transcript, compactBoundary("cmp-sync-first", t0 + 5000));
    appendJsonl(transcript, userLine("u2", "p2", "continue after compact", t0 + 6000));
    appendJsonl(transcript, assistantLine("a2", "p2", "ready", t0 + 6100));

    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    const afterSync = readState(box.dataDir, sid);
    assert.ok((afterSync.compactionGen ?? 0) >= 1, "sync must advance compactionGen");
    assert.equal(afterSync.ledger, undefined, "sync must clear ledger on fresh compaction");

    // Next recall MUST restore the constraint.
    const r2 = await runHookScript(
      RECALL,
      { session_id: sid, prompt_id: "p3", prompt: "can I merge this PR now", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    assert.ok(r2.json?.hookSpecificOutput?.additionalContext?.includes("Never skip unit tests"));
  } finally {
    await engine.close();
  }
});

test("cumulative engineCompactionCount exceeds 100-item dedupe cap and verified incremental cursor handles append + rewrite", async () => {
  // Cumulative count beyond STATE_MAX_COMPACTIONS (100)
  let st = {};
  const ids = Array.from({ length: 105 }, (_, i) => `cmp-${i + 1}`);
  st = recordCommittedCompactions(st, ids);
  assert.equal(st.engineCompactions.length, 100);
  assert.equal(compactionCountForEngine(st), 105);

  // Incremental cursor on a 25-turn transcript
  const dir = tempDir();
  const file = path.join(dir, "long.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 15, 0, 0);
  for (let i = 0; i < 25; i += 1) {
    appendJsonl(file, userLine(`u-${i}`, `p-${i}`, `turn ${i}`, t0 + i * 100));
    appendJsonl(file, assistantLine(`a-${i}`, `p-${i}`, `reply ${i}`, t0 + i * 100 + 20));
  }
  const first = await scanCompactionsIncremental(file, null);
  assert.ok(first.nextCursor && first.nextCursor.offset > 0 && first.nextCursor.anchorHash);

  // Append compaction + new turn -> incremental resume preserves exact global entryIndex!
  appendJsonl(file, compactBoundary("cmp-inc-1", t0 + 50_000));
  appendJsonl(file, userLine("u-25", "p-25", "after compaction", t0 + 51_000));
  const resumed = await scanCompactionsIncremental(file, first.nextCursor);
  const full = await scanCompactionsIncremental(file, null);
  assert.equal(resumed.scan.compactions.length, 1);
  assert.equal(resumed.scan.compactions[0].entryIndex, full.scan.compactions[0].entryIndex);
  assert.equal(resumed.scan.compactions[0].id, "cmp-inc-1");

  // Overwriting file in-place invalidates anchorHash and falls back to full scan safely.
  fs.writeFileSync(file, `${JSON.stringify(compactBoundary("cmp-rewritten", t0 + 60_000))}\n`);
  const fallback = await scanCompactionsIncremental(file, resumed.nextCursor);
  assert.equal(fallback.scan.compactions.length, 1);
  assert.equal(fallback.scan.compactions[0].id, "cmp-rewritten");
  assert.equal(fallback.scan.compactions[0].entryIndex, 0);
});

test("same-path log rotation resets frontier by fileId so index-0 compaction clears ledger and writes to engine", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "log-rotate-1";
  const transcript = path.join(box.home, "rotating.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 18, 0, 0);

  engine.setSearch(() => ({
    items: [
      amItem("ctx-r", "constraint_context", "context", "Rotation"),
      amItem("c-rot", "constraint", "constraint", "Always verify rotated log generation", { version: 1 }),
    ],
    truncated: null,
    degraded: [],
  }));

  // Original log file with 20 turns (40 entries: indices 0..39).
  const origLines = [];
  for (let i = 0; i < 20; i += 1) {
    origLines.push(JSON.stringify(userLine(`ru-${i}`, `rp-${i}`, `orig turn ${i}`, t0 + i * 100)));
    origLines.push(JSON.stringify(assistantLine(`ra-${i}`, `rp-${i}`, `orig reply ${i}`, t0 + i * 100 + 20)));
  }
  fs.writeFileSync(transcript, `${origLines.join("\n")}\n`);

  try {
    const r1 = await runHookScript(
      RECALL,
      { session_id: sid, prompt_id: "rp-19", prompt: "check rotation rules now", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    assert.ok(r1.json?.hookSpecificOutput?.additionalContext?.includes("Always verify rotated log generation"));
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "rp-19", cwd: box.home, transcript_path: transcript }, box.env);
    assert.equal(readState(box.dataDir, sid).lastCommittedEntryIndex, 39);

    // Rotate the file at the EXACT SAME PATH (unlink + new file -> new inode & fileId!) starting at index 0 with a compaction!
    fs.unlinkSync(transcript);
    appendJsonl(transcript, compactBoundary("cmp-rotated-0", t0 + 100_000));
    appendJsonl(transcript, userLine("ru-new", "rp-new", "question after log rotation", t0 + 101_000));
    appendJsonl(transcript, assistantLine("ra-new", "rp-new", "reply after log rotation", t0 + 101_100));

    // Next recall MUST observe cmp-rotated-0 at index 0, clear ledger, and re-deliver c-rot!
    const r2 = await runHookScript(
      RECALL,
      { session_id: sid, prompt_id: "rp-new", prompt: "question after log rotation", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    assert.ok(r2.json?.hookSpecificOutput?.additionalContext?.includes("Always verify rotated log generation"), "constraint must restore after same-path rotation");
    assert.ok((readState(box.dataDir, sid).compactionGen ?? 0) >= 1);

    // Stop commits cmp-rotated-0 to engine!
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "rp-new", cwd: box.home, transcript_path: transcript }, box.env);
    const comps = engine.sessions.get(sid).turns.filter((m) => m.role === "compaction");
    assert.equal(comps.length, 1);
    assert.equal(comps[0].message_id, "compaction:cmp-rotated-0");
  } finally {
    await engine.close();
  }
});

test("upgrading/resuming existing sealed engine session via automatic Stop never appends historical compaction to tail", async () => {
  const engine = await startFakeEngine();
  const sid = "upgrade-resume-1";
  const t0 = Date.UTC(2026, 11, 9, 19, 0, 0);
  // Pre-seed engine session as an older sealed plugin would have left it: A and B stored, NO compaction stored.
  engine.sessions.set(sid, {
    id: sid,
    subject_id: "alice",
    project_id: null,
    agent: "claude-code",
    mode: "auto",
    closed_at: "2026-12-09T19:01:00Z",
    turns: [
      { message_id: "user:u-A", sender_id: "alice", role: "user", timestamp: t0, content: "turn A", seq: 1 },
      { message_id: "assistant:a-A", sender_id: "claude-code", role: "assistant", timestamp: t0 + 100, content: "reply A", seq: 2 },
      { message_id: "user:u-B", sender_id: "alice", role: "user", timestamp: t0 + 2000, content: "turn B", seq: 3 },
      { message_id: "assistant:a-B", sender_id: "claude-code", role: "assistant", timestamp: t0 + 2100, content: "reply B", seq: 4 },
    ],
    task_id: "task-old",
  });

  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  // Simulate legacy local state after SessionEnd seal: wrote=false, no frontier fields at all.
  writeState(box.dataDir, sid, { wrote: false, warned: false, recalls: 2, prompts: {}, upload: true });

  const transcript = path.join(box.home, "upgrade.jsonl");
  appendJsonl(transcript, userLine("u-A", "p-A", "turn A", t0));
  appendJsonl(transcript, assistantLine("a-A", "p-A", "reply A", t0 + 100));
  appendJsonl(transcript, compactBoundary("cmp-historical", t0 + 1000));
  appendJsonl(transcript, userLine("u-B", "p-B", "turn B", t0 + 2000));
  appendJsonl(transcript, assistantLine("a-B", "p-B", "reply B", t0 + 2100));
  appendJsonl(transcript, userLine("u-C", "p-C", "turn C after upgrade", t0 + 5000));
  appendJsonl(transcript, assistantLine("a-C", "p-C", "reply C after upgrade", t0 + 5100));

  try {
    // Automatic Stop for C must inspect engine last_seq (4 > 0) and refuse to append cmp-historical after B!
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p-C", cwd: box.home, transcript_path: transcript }, box.env);
    const turns = engine.sessions.get(sid).turns;
    assert.deepEqual(turns.map((m) => m.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
    assert.equal(turns.filter((m) => m.role === "compaction").length, 0, "historical compaction must NEVER be appended after B");

    // Frontier is now established at C: a future genuine compaction before D IS captured cleanly!
    appendJsonl(transcript, compactBoundary("cmp-future", t0 + 10_000));
    appendJsonl(transcript, userLine("u-D", "p-D", "turn D after new compaction", t0 + 11_000));
    appendJsonl(transcript, assistantLine("a-D", "p-D", "reply D", t0 + 11_100));
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "p-D", cwd: box.home, transcript_path: transcript }, box.env);
    const afterD = engine.sessions.get(sid).turns;
    assert.deepEqual(afterD.slice(-3).map((m) => m.role), ["compaction", "user", "assistant"]);
    assert.equal(afterD.at(-3).message_id, "compaction:cmp-future");
  } finally {
    await engine.close();
  }
});

test("same-path log rotation where the VERY FIRST hook is /sync still commits index-0 compaction and clears ledger", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "rotate-direct-sync-1";
  const transcript = path.join(box.home, "rot-sync.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 20, 20, 0);

  // Sync turn 1 on original file.
  appendJsonl(transcript, userLine("u1", "p1", "initial synced turn", t0));
  appendJsonl(transcript, assistantLine("a1", "p1", "initial synced reply", t0 + 100));

  try {
    const s1 = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    assert.match(s1.json.stopReason, /synced 2 of 2/);
    updateState(box.dataDir, sid, {
      ledger: { tasks: [], lines: [], states: [], constraints: ["c-1@v1"], experiences: [] },
    });

    // Move original file away and write a brand-new file at the SAME path starting with compaction at index 0!
    fs.renameSync(transcript, `${transcript}.old`);
    appendJsonl(transcript, compactBoundary("cmp-rot-sync-0", t0 + 5000));
    appendJsonl(transcript, userLine("u2", "p2", "post-rotation user", t0 + 6000));
    appendJsonl(transcript, assistantLine("a2", "p2", "post-rotation reply", t0 + 6100));

    // Run /sync DIRECTLY as the very first hook after rotation!
    const s2 = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    assert.match(s2.json.stopReason, /synced 3 of 3/);
    const comps = engine.sessions.get(sid).turns.filter((m) => m.role === "compaction");
    assert.equal(comps.length, 1, "direct /sync after rotation must commit the index-0 compaction");
    assert.equal(comps[0].message_id, "compaction:cmp-rot-sync-0");
    const st = readState(box.dataDir, sid);
    assert.ok((st.compactionGen ?? 0) >= 1, "compactionGen must advance on direct /sync after rotation");
    assert.equal(st.ledger, undefined, "ledger must be cleared on direct /sync after rotation");
  } finally {
    await engine.close();
  }
});

test("restoring same log content onto a new inode and appending C aligns overlap frontier so old compaction is NEVER appended", async () => {
  const engine = await startFakeEngine();
  const sid = "restore-inode-overlap-1";
  const t0 = Date.UTC(2026, 11, 9, 21, 30, 0);
  // Pre-seed engine with A and B (no compaction stored on engine).
  engine.sessions.set(sid, {
    id: sid,
    subject_id: "alice",
    project_id: null,
    agent: "claude-code",
    mode: "auto",
    closed_at: null,
    turns: [
      { message_id: "user:u-A", sender_id: "alice", role: "user", timestamp: t0, content: "turn A", seq: 1 },
      { message_id: "assistant:a-A", sender_id: "claude-code", role: "assistant", timestamp: t0 + 100, content: "reply A", seq: 2 },
      { message_id: "user:u-B", sender_id: "alice", role: "user", timestamp: t0 + 2000, content: "turn B", seq: 3 },
      { message_id: "assistant:a-B", sender_id: "claude-code", role: "assistant", timestamp: t0 + 2100, content: "reply B", seq: 4 },
    ],
    task_id: null,
  });

  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const transcript = path.join(box.home, "overlap.jsonl");
  appendJsonl(transcript, userLine("u-A", "p-A", "turn A", t0));
  appendJsonl(transcript, assistantLine("a-A", "p-A", "reply A", t0 + 100));
  appendJsonl(transcript, compactBoundary("cmp-old-hist", t0 + 1000));
  appendJsonl(transcript, userLine("u-B", "p-B", "turn B", t0 + 2000));
  appendJsonl(transcript, assistantLine("a-B", "p-B", "reply B", t0 + 2100));

  try {
    // 1. First /sync skips cmp-old-hist and records committedFileId + committedMessageIds + lastCommittedTurnId=p-B.
    const s1 = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    assert.match(s1.json.stopReason, /synced 4 of 4/);
    assert.equal(engine.sessions.get(sid).turns.filter((m) => m.role === "compaction").length, 0);

    // 2. Copy original content onto a BRAND-NEW inode at the same path and append turn C!
    const oldContent = fs.readFileSync(transcript, "utf8");
    fs.unlinkSync(transcript);
    fs.writeFileSync(transcript, oldContent);
    appendJsonl(transcript, userLine("u-C", "p-C", "turn C after restore", t0 + 5000));
    appendJsonl(transcript, assistantLine("a-C", "p-C", "reply C after restore", t0 + 5100));

    // 3. Second /sync MUST align overlap frontier at B and skip cmp-old-hist (engine stays [A, B, C], 0 compactions)!
    const s2 = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    assert.match(s2.json.stopReason, /synced 6 of 6/);
    const turns = engine.sessions.get(sid).turns;
    assert.deepEqual(turns.map((m) => m.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
    assert.equal(turns.filter((m) => m.role === "compaction").length, 0, "restored inode must NEVER append old compaction after B");

    // 4. A genuinely NEW compaction appended AFTER C IS committed cleanly!
    appendJsonl(transcript, compactBoundary("cmp-after-C", t0 + 9000));
    appendJsonl(transcript, userLine("u-D", "p-D", "turn D", t0 + 10_000));
    appendJsonl(transcript, assistantLine("a-D", "p-D", "reply D", t0 + 10_100));
    await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    const afterD = engine.sessions.get(sid).turns;
    assert.deepEqual(afterD.slice(-3).map((m) => m.role), ["compaction", "user", "assistant"]);
    assert.equal(afterD.at(-3).message_id, "compaction:cmp-after-C");
  } finally {
    await engine.close();
  }
});
