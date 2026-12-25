import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runCommand } from "../hooks/scripts/lib/commands.js";
import { recall } from "../hooks/scripts/lib/recall.js";
import { lockPathFor, readState } from "../hooks/scripts/lib/state.js";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox } from "./helpers/run-hook.js";
import { appendJsonl, assistantLine, userLine, compactBoundary } from "./helpers/agent-fixtures.js";

const RECALL = "hooks/scripts/recall.js";
const CAPTURE = "hooks/scripts/capture.js";

test("partial 503-message /sync failure does not drop compactions in batch 2 on retry", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "sync-retry-503";
  const transcript = path.join(box.home, "503.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 12, 0, 0);

  // 250 user+assistant turns (500 messages in batch 1) + 1 compaction + 1 turn (3 messages in batch 2) = 503 messages.
  const lines = [];
  for (let i = 0; i < 250; i += 1) {
    lines.push(JSON.stringify(userLine(`u-${i}`, `p-${i}`, `turn ${i}`, t0 + i * 100)));
    lines.push(JSON.stringify(assistantLine(`a-${i}`, `p-${i}`, `reply ${i}`, t0 + i * 100 + 20)));
  }
  lines.push(JSON.stringify(compactBoundary("cmp-batch2", t0 + 300_000)));
  lines.push(JSON.stringify(userLine("u-tail", "p-tail", "final tail question", t0 + 301_000)));
  lines.push(JSON.stringify(assistantLine("a-tail", "p-tail", "final tail answer", t0 + 301_100)));
  fs.writeFileSync(transcript, `${lines.join("\n")}\n`);

  let batch2Failures = 0;
  engine.setFailAdd((body) => {
    if (body.messages.some((m) => m.role === "compaction") && batch2Failures === 0) {
      batch2Failures += 1;
      return "fail";
    }
    return null;
  });

  try {
    const first = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    assert.match(first.json.stopReason, /500 of 503/);
    assert.equal(engine.sessions.get(sid).turns.filter((m) => m.role === "compaction").length, 0);

    const second = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    assert.match(second.json.stopReason, /synced 503 of 503/);
    const comps = engine.sessions.get(sid).turns.filter((m) => m.role === "compaction");
    assert.equal(comps.length, 1, "batch-2 compaction must be committed on retry, never silently dropped");
    assert.equal(comps[0].message_id, "compaction:cmp-batch2");
  } finally {
    await engine.close();
  }
});

test("agent_memory mode aborts write when second 409 fails re-verification (even with no boundProject)", async () => {
  const engine = await startFakeEngine();
  // Pre-seed session owned by a different agent so BOTH mode:"work" AND omitted-mode open return 409!
  engine.sessions.set("conflict-agent-1", {
    id: "conflict-agent-1",
    subject_id: "alice",
    project_id: null,
    agent: "other-agent",
    mode: "auto",
    closed_at: null,
    turns: [],
    task_id: null,
  });
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const transcript = path.join(box.home, "conflict.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 14, 0, 0);
  appendJsonl(transcript, userLine("u1", "p1", "should abort on second 409", t0));
  appendJsonl(transcript, assistantLine("a1", "p1", "reply", t0 + 100));

  try {
    const res = await runHookScript(
      CAPTURE,
      { session_id: "conflict-agent-1", prompt_id: "p1", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    assert.equal(res.code, 0);
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 2, "initial mode:work open + mode-less re-verify");
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0, "must NOT append when second 409 fails");
  } finally {
    await engine.close();
  }
});

test("single 502-event turn spanning batch-500 and mid-turn compaction retries cleanly, and batch persistence failure stops sync", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "single-long-turn-502";
  const transcript = path.join(box.home, "long-turn.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 17, 0, 0);

  // ONE single turn `p-long` with 250 assistant tool_use + 250 user tool_result (500 messages in batch 1),
  // followed by a mid-turn compaction (entry 500) and final assistant reply (entry 501) = 502 messages total!
  const lines = [];
  for (let i = 0; i < 250; i += 1) {
    lines.push(JSON.stringify({
      type: "assistant",
      uuid: `tu-${i}`,
      promptId: "p-long",
      requestId: `req-${i}`,
      timestamp: new Date(t0 + i * 20).toISOString(),
      message: { role: "assistant", content: [{ type: "tool_use", id: `call-${i}`, name: "read", input: { i } }] },
    }));
    lines.push(JSON.stringify({
      type: "user",
      uuid: `tr-${i}`,
      promptId: "p-long",
      timestamp: new Date(t0 + i * 20 + 10).toISOString(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: `call-${i}`, content: `ok-${i}` }] },
    }));
  }
  lines.push(JSON.stringify(compactBoundary("cmp-in-long-turn", t0 + 100_000)));
  lines.push(JSON.stringify(assistantLine("a-long-final", null, "All 250 reads complete.", t0 + 101_000)));
  fs.writeFileSync(transcript, `${lines.join("\n")}\n`);

  let failedOnce = false;
  engine.setFailAdd((body) => {
    if (body.session_id === sid && body.messages.some((m) => m.role === "compaction") && !failedOnce) {
      failedOnce = true;
      return "fail";
    }
    return null;
  });

  try {
    const first = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    assert.match(first.json.stopReason, /500 of 502/);
    assert.equal(engine.sessions.get(sid).turns.filter((m) => m.role === "compaction").length, 0);
    // Frontier must stay at 499 (NOT jump to turnEnd 501)!
    assert.equal(readState(box.dataDir, sid).lastCommittedEntryIndex, 499);
    assert.equal(readState(box.dataDir, sid).lastCommittedTurnId, undefined);

    const second = await runHookScript(RECALL, { session_id: sid, prompt: "/everos:sync", cwd: box.home, transcript_path: transcript }, box.env);
    assert.match(second.json.stopReason, /502 of 502/);
    const comps = engine.sessions.get(sid).turns.filter((m) => m.role === "compaction");
    assert.equal(comps.length, 1, "mid-turn compaction in batch 2 must survive retry on single long turn");
    assert.equal(comps[0].message_id, "compaction:cmp-in-long-turn");

    // Persistence failure test: holding a live PID lock during batch 1 causes /sync to stop & report failure.
    const lockSid = "sync-persist-fail-1";
    const lockFile = lockPathFor(box.dataDir, lockSid);
    let lockedOnce = false;
    engine.setFailAdd((body) => {
      if (body.session_id === lockSid && !lockedOnce) {
        lockedOnce = true;
        fs.mkdirSync(path.dirname(lockFile), { recursive: true });
        fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      }
      return null;
    });
    const config = {
      url: engine.url,
      key: KEY,
      subject: "alice",
      profile: "default",
      dataDir: box.dataDir,
      memory: "agent_memory",
      lang: "en",
      recallTimeoutMs: 5000,
    };
    try {
      const pFail = await runCommand(
        { name: "sync" },
        { session_id: lockSid, cwd: box.home, transcript_path: transcript },
        { config, debug: () => {} },
      );
      assert.match(pFail.stop, /could not save local session state/i);
      assert.equal(engine.only("POST", "/api/v3/memories/add").filter((r) => r.body.session_id === lockSid).length, 1, "must stop after batch 1 when persistence fails");
    } finally {
      try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
    }
  } finally {
    await engine.close();
  }
});

test("write-ahead syncIntent recovers batch-2 compaction on retry after batch-1 remote success + local persistence failure", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "wal-recovery-503";
  const transcript = path.join(box.home, "wal-503.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 20, 30, 0);

  // 500 ordinary messages + 1 compaction (index 500) + 2 tail messages = 503 events.
  const lines = [];
  for (let i = 0; i < 250; i += 1) {
    lines.push(JSON.stringify(userLine(`wu-${i}`, `wp-${i}`, `wal turn ${i}`, t0 + i * 100)));
    lines.push(JSON.stringify(assistantLine(`wa-${i}`, `wp-${i}`, `wal reply ${i}`, t0 + i * 100 + 20)));
  }
  lines.push(JSON.stringify(compactBoundary("cmp-wal-500", t0 + 300_000)));
  lines.push(JSON.stringify(userLine("wu-tail", "wp-tail", "wal tail q", t0 + 301_000)));
  lines.push(JSON.stringify(assistantLine("wa-tail", "wp-tail", "wal tail a", t0 + 301_100)));
  fs.writeFileSync(transcript, `${lines.join("\n")}\n`);

  const lockFile = lockPathFor(box.dataDir, sid);
  let lockedOnce = false;
  engine.setFailAdd((body) => {
    // Allow batch 1 to succeed remotely, then immediately hold a live PID lock
    // so post-batch local persistence fails right after batch 1 commits!
    if (body.session_id === sid && !lockedOnce) {
      lockedOnce = true;
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    }
    return null;
  });

  const config = {
    url: engine.url,
    key: KEY,
    subject: "alice",
    profile: "default",
    dataDir: box.dataDir,
    memory: "agent_memory",
    lang: "en",
    recallTimeoutMs: 5000,
  };

  try {
    const first = await runCommand(
      { name: "sync" },
      { session_id: sid, cwd: box.home, transcript_path: transcript },
      { config, debug: () => {} },
    );
    assert.match(first.stop, /500 of 503/);
    assert.match(first.stop, /could not save local session state/i);
    assert.equal(engine.sessions.get(sid).turns.length, 500);
    assert.equal(engine.sessions.get(sid).turns.filter((m) => m.role === "compaction").length, 0);

    // Release temporary lock and retry /sync as instructed!
    fs.unlinkSync(lockFile);
    const second = await runCommand(
      { name: "sync" },
      { session_id: sid, cwd: box.home, transcript_path: transcript },
      { config, debug: () => {} },
    );
    assert.match(second.stop, /synced 503 of 503/);
    const turns = engine.sessions.get(sid).turns;
    assert.equal(turns.length, 503, "engine must have all 503 events including the compaction");
    const comps = turns.filter((m) => m.role === "compaction");
    assert.equal(comps.length, 1, "batch-2 compaction must survive retry via write-ahead syncIntent");
    assert.equal(comps[0].message_id, "compaction:cmp-wal-500");
    assert.equal(readState(box.dataDir, sid).syncIntent, undefined, "syncIntent cleared after full sync");
  } finally {
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
    await engine.close();
  }
});

test("Stop defers while syncIntent is pending so intervening recall->Stop does not cause /sync retry to drop batch-2 compaction", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const sid = "wal-stop-intervene-505";
  const transcript = path.join(box.home, "wal-stop.jsonl");
  const t0 = Date.UTC(2026, 11, 9, 21, 20, 0);

  const lines = [];
  for (let i = 0; i < 250; i += 1) {
    lines.push(JSON.stringify(userLine(`su-${i}`, `sp-${i}`, `turn ${i}`, t0 + i * 100)));
    lines.push(JSON.stringify(assistantLine(`sa-${i}`, `sp-${i}`, `reply ${i}`, t0 + i * 100 + 20)));
  }
  lines.push(JSON.stringify(compactBoundary("cmp-wal-stop", t0 + 300_000)));
  lines.push(JSON.stringify(userLine("su-tail", "sp-tail", "tail q", t0 + 301_000)));
  lines.push(JSON.stringify(assistantLine("sa-tail", "sp-tail", "tail a", t0 + 301_100)));
  fs.writeFileSync(transcript, `${lines.join("\n")}\n`);

  const lockFile = lockPathFor(box.dataDir, sid);
  let lockedOnce = false;
  engine.setFailAdd((body) => {
    if (body.session_id === sid && !lockedOnce) {
      lockedOnce = true;
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    }
    return null;
  });
  const config = {
    url: engine.url,
    key: KEY,
    subject: "alice",
    profile: "default",
    dataDir: box.dataDir,
    memory: "agent_memory",
    lang: "en",
    recallTimeoutMs: 5000,
  };

  try {
    // 1. First /sync commits batch 1 (500/503) remotely, then post-batch save fails -> syncIntent stays pending.
    const s1 = await runCommand({ name: "sync" }, { session_id: sid, cwd: box.home, transcript_path: transcript }, { config, debug: () => {} });
    assert.match(s1.stop, /500 of 503/);
    fs.unlinkSync(lockFile);

    // 2. Intervening normal turn: recall -> Stop (2 new events = 505 total). Stop MUST defer while syncIntent is unresolved!
    appendJsonl(transcript, userLine("su-extra", "sp-extra", "intervening question", t0 + 305_000));
    appendJsonl(transcript, assistantLine("sa-extra", "sp-extra", "intervening reply", t0 + 305_100));
    await runHookScript(
      RECALL,
      { session_id: sid, prompt_id: "sp-extra", prompt: "intervening question", cwd: box.home, transcript_path: transcript },
      box.env,
    );
    await runHookScript(CAPTURE, { session_id: sid, prompt_id: "sp-extra", cwd: box.home, transcript_path: transcript }, box.env);
    assert.equal(engine.sessions.get(sid).turns.length, 500, "Stop must defer and not jump ahead of unresolved syncIntent");

    // 3. Retry /sync -> recovers ALL 505 events in exact order including cmp-wal-stop and clears syncIntent!
    const s2 = await runCommand({ name: "sync" }, { session_id: sid, cwd: box.home, transcript_path: transcript }, { config, debug: () => {} });
    assert.match(s2.stop, /synced 505 of 505/);
    const turns = engine.sessions.get(sid).turns;
    assert.equal(turns.length, 505);
    assert.equal(turns[500].role, "compaction");
    assert.equal(turns[500].message_id, "compaction:cmp-wal-stop");
    assert.equal(readState(box.dataDir, sid).syncIntent, undefined);
  } finally {
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
    await engine.close();
  }
});
