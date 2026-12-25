import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  readAllMessages,
  readConversationBefore,
  readTurn,
  scanCompactionsIncremental,
  toEverosMessages,
} from "../hooks/scripts/lib/transcript.js";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { readState } from "../hooks/scripts/lib/state.js";

const RECALL = "hooks/scripts/recall.js";
const CAPTURE = "hooks/scripts/capture.js";

const meta = (turn) => ({ internal_chat_message_metadata_passthrough: { turn_id: turn } });
function appendJsonl(file, entry) {
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}
function msgEntry(role, text, id, turn, tsMs, extra = {}) {
  return {
    timestamp: new Date(tsMs).toISOString(),
    ordinal: extra.ordinal ?? 0,
    type: "response_item",
    payload: {
      type: "message",
      id,
      role,
      content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
      ...(extra.phase !== undefined ? { phase: extra.phase } : {}),
      ...meta(turn),
    },
  };
}

test("Codex filters commentary phase, preserves final and legacy no-phase replies, and matches Stop vs sync identically", async () => {
  const dir = tempDir();
  const rollout = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(rollout, "");
  const t0 = Date.UTC(2026, 11, 9, 13, 0, 0);

  appendJsonl(rollout, msgEntry("user", "fix the parser bug", "u1", "t1", t0, { ordinal: 1 }));
  appendJsonl(rollout, msgEntry("assistant", "Thinking through files...", "a-comm", "t1", t0 + 100, { ordinal: 2, phase: "commentary" }));
  appendJsonl(rollout, msgEntry("assistant", "Fixed the off-by-one bug.", "a-fin", "t1", t0 + 200, { ordinal: 3, phase: "final" }));
  appendJsonl(rollout, msgEntry("user", "legacy follow up", "u2", "t2", t0 + 1000, { ordinal: 4 }));
  appendJsonl(rollout, msgEntry("assistant", "Legacy reply without phase.", "a-leg", "t2", t0 + 1200, { ordinal: 5 }));

  const ids = { userId: "alice", agentId: "codex" };
  const turn1 = toEverosMessages(await readTurn(rollout, "t1", { attempts: 1, delayMs: 1 }), ids);
  const turn2 = toEverosMessages(await readTurn(rollout, "t2", { attempts: 1, delayMs: 1 }), ids);
  const all = await readAllMessages(rollout, ids);

  assert.deepEqual([...turn1, ...turn2], all, "Stop and sync emit identical message_id, content, and timestamp");
  assert.deepEqual(all.map((m) => m.content), [
    "fix the parser bug",
    "Fixed the off-by-one bug.",
    "legacy follow up",
    "Legacy reply without phase.",
  ]);
  assert.ok(!all.some((m) => m.content.includes("Thinking through files")));

  const before = await readConversationBefore(rollout, { allowedTurns: ["t1", "t2"] });
  assert.deepEqual(before, [
    ["user", "fix the parser bug"],
    ["agent", "Fixed the off-by-one bug."],
    ["user", "legacy follow up"],
    ["agent", "Legacy reply without phase."],
  ]);
});

test("Codex skips compacted replacement_history snapshots while preserving genuine duplicate user turns and compaction order", async () => {
  const dir = tempDir();
  const rollout = path.join(dir, "rollout-compact.jsonl");
  fs.writeFileSync(rollout, "");
  const t0 = Date.UTC(2026, 11, 9, 14, 0, 0);

  // Genuine user turn 1
  appendJsonl(rollout, msgEntry("user", "run pytest", "u1", "t1", t0, { ordinal: 1 }));
  appendJsonl(rollout, msgEntry("assistant", "All 10 tests passed.", "a1", "t1", t0 + 500, { ordinal: 2, phase: "final" }));

  // Compacted event carrying replacement_history snapshot repeating the historical user message
  appendJsonl(rollout, {
    timestamp: new Date(t0 + 2000).toISOString(),
    ordinal: 3,
    type: "compacted",
    payload: {
      message: "encrypted-or-internal-summary-never-sent",
      replacement_history: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "run pytest" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "SNAPSHOT_ONLY_USER" }] },
      ],
    },
  });

  // Genuine user turn 2 saying the EXACT same phrase again!
  appendJsonl(rollout, msgEntry("user", "run pytest", "u2", "t2", t0 + 5000, { ordinal: 4 }));
  appendJsonl(rollout, msgEntry("assistant", "All 12 tests passed now.", "a2", "t2", t0 + 5500, { ordinal: 5, phase: "final" }));

  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

  try {
    // Capture turn 1, then capture turn 2 (which must prepend compaction with empty content).
    await runHookScript(CAPTURE, { session_id: "cx-1", turn_id: "t1", cwd: dir, transcript_path: rollout }, box.env);
    await runHookScript(CAPTURE, { session_id: "cx-1", turn_id: "t2", cwd: dir, transcript_path: rollout }, box.env);

    const stored = engine.sessions.get("cx-1").turns;
    assert.deepEqual(stored.map((m) => m.role), ["user", "assistant", "compaction", "user", "assistant"]);
    assert.equal(stored[2].content, "", "Codex compaction always uses empty summary");
    assert.deepEqual(stored.filter((m) => m.role === "user").map((m) => m.content), ["run pytest", "run pytest"]);
    assert.ok(!JSON.stringify(stored).includes("SNAPSHOT_ONLY_USER"));

    // Recall after compaction only puts post-compaction allowed turns in `before` and reports compactions: 1.
    const queries = [];
    engine.setSearch((body) => { queries.push(body); return { items: [], truncated: null, degraded: [] }; });
    await runHookScript(RECALL, { session_id: "cx-1", prompt: "check test results", cwd: dir, transcript_path: rollout }, box.env);
    const q = JSON.parse(queries[0].query);
    assert.equal(q.host, "codex");
    assert.equal(q.compactions, 1);
    assert.deepEqual(q.before, [["user", "run pytest"], ["agent", "All 12 tests passed now."]]);

    // /sync deduplicates cleanly and preserves exact same compaction count.
    const syncRes = await runHookScript(RECALL, { session_id: "cx-1", prompt: "$everos:sync", cwd: dir, transcript_path: rollout }, box.env);
    assert.match(syncRes.json.stopReason, /synced/);
    assert.equal(readState(box.dataDir, "cx-1").engineCompactions?.length, 1);
  } finally {
    await engine.close();
  }
});

test("Codex mid-turn compaction preserves [user, compaction, assistant] identically in Stop and sync and keeps reply in before", async () => {
  const dir = tempDir();
  const rollout = path.join(dir, "rollout-mid-turn.jsonl");
  fs.writeFileSync(rollout, "");
  const t0 = Date.UTC(2026, 11, 9, 16, 0, 0);

  appendJsonl(rollout, msgEntry("user", "migrate the worker loop", "u-mid", "t-mid", t0, { ordinal: 1 }));
  appendJsonl(rollout, {
    timestamp: new Date(t0 + 500).toISOString(),
    ordinal: 2,
    type: "compacted",
    payload: { message: "", replacement_history: [] },
  });
  appendJsonl(rollout, msgEntry("assistant", "Worker loop migrated cleanly.", "a-mid", "t-mid", t0 + 1000, { ordinal: 3, phase: "final" }));

  const engineStop = await startFakeEngine();
  const engineSync = await startFakeEngine();
  const boxStop = sandbox({ url: engineStop.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  const boxSync = sandbox({ url: engineSync.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });

  try {
    await runHookScript(CAPTURE, { session_id: "cx-mid", turn_id: "t-mid", cwd: dir, transcript_path: rollout }, boxStop.env);
    await runHookScript(RECALL, { session_id: "cx-mid", prompt: "$everos:sync", cwd: dir, transcript_path: rollout }, boxSync.env);

    const stopTurns = engineStop.sessions.get("cx-mid").turns;
    const syncTurns = engineSync.sessions.get("cx-mid").turns;
    assert.deepEqual(stopTurns.map((m) => m.role), ["user", "compaction", "assistant"]);
    assert.deepEqual(
      stopTurns.map((m) => [m.message_id, m.role, m.content]),
      syncTurns.map((m) => [m.message_id, m.role, m.content]),
    );

    const before = await readConversationBefore(rollout, { allowedTurns: ["t-mid"] });
    assert.deepEqual(before, [["agent", "Worker loop migrated cleanly."]]);

    // Incremental cursor on Codex rollout resumes with exact global entryIndex and falls back on rewrite.
    const first = await scanCompactionsIncremental(rollout, null);
    assert.ok(first.nextCursor && first.nextCursor.offset > 0 && first.nextCursor.anchorHash);
    appendJsonl(rollout, {
      timestamp: new Date(t0 + 5000).toISOString(),
      ordinal: 4,
      type: "compacted",
      payload: { message: "", replacement_history: [] },
    });
    const resumed = await scanCompactionsIncremental(rollout, first.nextCursor);
    const full = await scanCompactionsIncremental(rollout, null);
    assert.equal(resumed.scan.compactions.at(-1).entryIndex, full.scan.compactions.at(-1).entryIndex);
    assert.equal(resumed.scan.compactions.at(-1).id, full.scan.compactions.at(-1).id);
  } finally {
    await engineStop.close();
    await engineSync.close();
  }
});
