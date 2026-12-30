import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox } from "./helpers/run-hook.js";
import { loadConfig } from "../hooks/scripts/lib/config.js";
import {
  consolidateStatePath,
  countNewLeaves,
  maybeConsolidate,
  mutateConsolidationEntry,
  readConsolidationEntry,
} from "../hooks/scripts/lib/consolidate.js";
import { createClient } from "../hooks/scripts/lib/everos.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transcript-basic.jsonl");
const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

/** Build a valid 32-hex UUIDv7 id at the given epoch ms + sequence tail. */
function makeUuidv7(ms, seq = 0) {
  const head = Math.floor(ms).toString(16).padStart(12, "0");
  const tail = seq.toString(16).padStart(20, "0");
  return `${head}${tail}`;
}

function makeMemory({ id, type, subject = "alice", session = "s1", status = "valid", content = "item" }) {
  return {
    id,
    type,
    status,
    version: 1,
    content,
    scope: { kind: "subject", id: subject },
    source: { subject, session },
    why: { route: "list", rank: 1 },
    evidence: { nature: "inferred" },
  };
}

function makeLeaves(count, { baseMs = 1_765_440_000_000, startSeq = 1, subject = "alice", session = "s1", types = ["state", "experience", "constraint"] } = {}) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push(
      makeMemory({
        id: makeUuidv7(baseMs + i, startSeq + i),
        type: types[i % types.length],
        subject,
        session,
        content: `leaf-${startSeq + i}`,
      }),
    );
  }
  return out;
}

test("leaf-only counting ignores container nodes, teammates, retired items, and consolidation outputs", async () => {
  const baseMs = 1_765_440_000_000;
  const rows = [
    ...makeLeaves(29, { baseMs, startSeq: 1 }),
    // Container nodes must NEVER count toward the leaf threshold.
    ...makeLeaves(250, { baseMs: baseMs + 1000, startSeq: 1000, types: ["agent_node", "constraint_context"] }),
    // Teammates' shared leaves must NOT count.
    ...makeLeaves(200, { baseMs: baseMs + 2000, startSeq: 2000, subject: "bob", session: "bob-s1" }),
    // Consolidation's own outputs carry source.session = null and must NOT count.
    ...makeLeaves(250, { baseMs: baseMs + 3000, startSeq: 3000, session: null }),
    // Retired leaves must NOT count.
    makeMemory({ id: makeUuidv7(baseMs + 4000, 4000), type: "state", status: "superseded" }),
  ];

  const engine = await startFakeEngine({ transport: "fetch", memoriesFn: () => rows });
  const box = sandbox({ url: engine.url, key: KEY });
  const cfg = loadConfig(box.env);
  const client = createClient({ url: engine.url, key: KEY, fetchImpl: engine.fetchImpl });

  const counted = await countNewLeaves(client, { subjectId: "alice", watermark: {}, cap: 200 });
  assert.equal(counted.count, 29);

  // Even after > 4h idle, 29 leaves (< 30) must NOT trigger consolidation.
  const t0 = baseMs + 10_000;
  mutateConsolidationEntry(cfg, () => ({ lastActivityAt: t0 }));
  const res = await maybeConsolidate(client, cfg, { mode: "idle", subjectId: "alice", now: t0 + FOUR_HOURS_MS + 60_000 });
  assert.equal(res.triggered, false);
  assert.equal(res.reason, "below_threshold");
  assert.equal(res.count, 29);
  assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 0);
});

test("count trigger: 199 leaves while active does not trigger; 200th triggers immediately", async () => {
  const baseMs = 1_765_440_000_000;
  let rows = makeLeaves(199, { baseMs, startSeq: 1 });
  const engine = await startFakeEngine({ transport: "fetch", memoriesFn: () => rows });
  const box = sandbox({ url: engine.url, key: KEY, plugin: { consolidate_check_interval_ms: 0 } });
  const cfg = loadConfig(box.env);
  const client = createClient({ url: engine.url, key: KEY, fetchImpl: engine.fetchImpl });

  const t0 = baseMs + 5000;
  mutateConsolidationEntry(cfg, () => ({ lastActivityAt: t0 }));

  const under = await maybeConsolidate(client, cfg, { mode: "capture", subjectId: "alice", now: t0 + 10_000 });
  assert.equal(under.triggered, false);
  assert.equal(under.reason, "below_threshold");
  assert.equal(under.count, 199);
  assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 0);

  // Add the 200th leaf -> triggers immediately without waiting 4h.
  rows = makeLeaves(200, { baseMs, startSeq: 1 });
  const hit = await maybeConsolidate(client, cfg, { mode: "capture", subjectId: "alice", now: t0 + 20_000 });
  assert.equal(hit.triggered, true);
  assert.equal(hit.reason, "count");
  assert.equal(hit.count, 200);
  assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 1);
  assert.deepEqual(engine.only("POST", "/api/v3/memories/consolidate")[0].body, {});
});

test("idle trigger: >= 30 leaves triggers strictly after > 4h of inactivity (not at exact 4h)", async () => {
  const baseMs = 1_765_440_000_000;
  const rows = makeLeaves(30, { baseMs, startSeq: 1 });
  const engine = await startFakeEngine({ transport: "fetch", memoriesFn: () => rows });
  const box = sandbox({ url: engine.url, key: KEY });
  const cfg = loadConfig(box.env);
  const client = createClient({ url: engine.url, key: KEY, fetchImpl: engine.fetchImpl });

  const t0 = baseMs + 5000;
  // Exact 4h boundary is NOT strictly greater than 4h.
  mutateConsolidationEntry(cfg, () => ({ lastActivityAt: t0 }));
  const exact = await maybeConsolidate(client, cfg, {
    mode: "idle",
    subjectId: "alice",
    now: t0 + FOUR_HOURS_MS,
    touchActivity: false,
  });
  assert.equal(exact.triggered, false);
  assert.equal(exact.reason, "not_idle");
  assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 0);

  // 4h + 1ms triggers idle consolidation.
  const due = await maybeConsolidate(client, cfg, {
    mode: "idle",
    subjectId: "alice",
    now: t0 + FOUR_HOURS_MS + 1,
  });
  assert.equal(due.triggered, true);
  assert.equal(due.reason, "idle");
  assert.equal(due.count, 30);
  assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 1);
});

test("in-flight deduplication, watermark promotion on done, and no-advance + cooldown on dead", async () => {
  const baseMs = 1_765_440_000_000;
  let rows = makeLeaves(200, { baseMs, startSeq: 1 });
  const engine = await startFakeEngine({ transport: "fetch", memoriesFn: () => rows });
  const box = sandbox({ url: engine.url, key: KEY, plugin: { consolidate_check_interval_ms: 0 } });
  const cfg = loadConfig(box.env);
  const client = createClient({ url: engine.url, key: KEY, fetchImpl: engine.fetchImpl });

  const t0 = baseMs + 5000;
  const first = await maybeConsolidate(client, cfg, { mode: "capture", subjectId: "alice", now: t0 });
  assert.equal(first.triggered, true);
  const taskId1 = first.taskIds[0];
  assert.ok(taskId1);

  // While task 1 is still queued/running, more leaves must NOT enqueue a second run.
  rows = makeLeaves(220, { baseMs, startSeq: 1 });
  const dup = await maybeConsolidate(client, cfg, { mode: "capture", subjectId: "alice", now: t0 + 1000 });
  assert.equal(dup.triggered, false);
  assert.equal(dup.reason, "in_flight");
  assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 1);

  // Mark task 1 done -> watermark promotes to leaf 200; only the 20 newer leaves count now (< 30).
  engine.tasks.get(taskId1).state = "done";
  const afterDone = await maybeConsolidate(client, cfg, { mode: "capture", subjectId: "alice", now: t0 + 2000 });
  assert.equal(afterDone.triggered, false);
  assert.equal(afterDone.reason, "below_threshold");
  assert.equal(afterDone.count, 20);
  const entry = readConsolidationEntry(cfg);
  assert.equal(entry.pendingTaskId, undefined);
  assert.ok(entry.lastWatermarkId);
  assert.ok(entry.lastConsolidatedAt);

  // Add 180 more leaves after leaf 220 -> 200 new leaves since watermark -> triggers run 2 with `since`!
  rows = [...rows, ...makeLeaves(180, { baseMs: baseMs + 10_000, startSeq: 300 })];
  const second = await maybeConsolidate(client, cfg, { mode: "capture", subjectId: "alice", now: t0 + 3000 });
  assert.equal(second.triggered, true);
  assert.equal(second.reason, "count");
  assert.equal(second.count, 200);
  const calls = engine.only("POST", "/api/v3/memories/consolidate");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.since, entry.lastConsolidatedAt);

  // If task 2 dies, watermark must NOT advance and immediate retry must cool down.
  const taskId2 = second.taskIds[0];
  engine.tasks.get(taskId2).state = "dead";
  const afterDead = await maybeConsolidate(client, cfg, { mode: "capture", subjectId: "alice", now: t0 + 4000 });
  assert.equal(afterDead.triggered, false);
  assert.equal(afterDead.reason, "previous_failed");
  const entryAfterDead = readConsolidationEntry(cfg);
  assert.equal(entryAfterDead.lastWatermarkId, entry.lastWatermarkId, "dead task must not advance watermark");

  const cooling = await maybeConsolidate(client, cfg, { mode: "capture", subjectId: "alice", now: t0 + 5000 });
  assert.equal(cooling.triggered, false);
  assert.equal(cooling.reason, "cooldown");
});

test("paginates past consolidation summary states on page 1 to count daytime leaves accurately", async () => {
  const baseMs = 1_765_440_000_000;
  // 220 newest state rows are consolidation summaries (source.session = null),
  // followed by 35 older daytime state leaves (source.session = "s1").
  const rows = [
    ...makeLeaves(35, { baseMs, startSeq: 1, types: ["state"] }),
    ...makeLeaves(220, { baseMs: baseMs + 10_000, startSeq: 1000, types: ["state"], session: null }),
  ];
  const engine = await startFakeEngine({ transport: "fetch", memoriesFn: () => rows });
  const client = createClient({ url: engine.url, key: KEY, fetchImpl: engine.fetchImpl });

  const counted = await countNewLeaves(client, { subjectId: "alice", watermark: {}, cap: 200 });
  assert.equal(counted.count, 35);
});

test("hook integration: SessionStart triggers on >4h idle with >=30 leaves; Stop triggers on >=200 leaves", async () => {
  const baseMs = Date.now() - FOUR_HOURS_MS - 120_000;
  let rows = makeLeaves(32, { baseMs, startSeq: 1 });
  const engine = await startFakeEngine({ memoriesFn: () => rows });
  const box = sandbox({
    url: engine.url,
    key: KEY,
    plugin: { memory: "agent_memory", consolidate_check_interval_ms: 0 },
  });
  try {
    // Seed prior activity > 4h ago in the shared consolidate-state.json.
    const cfg = loadConfig(box.env);
    mutateConsolidationEntry(cfg, () => ({ lastActivityAt: Date.now() - FOUR_HOURS_MS - 60_000 }));
    assert.ok(fs.existsSync(consolidateStatePath(cfg)));

    const startRes = await runHookScript(
      "hooks/scripts/session-start.js",
      { session_id: "s-idle", cwd: box.home, hook_event_name: "SessionStart", source: "startup" },
      box.env,
    );
    assert.equal(startRes.code, 0);
    assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 1);

    // Mark first task done and bump leaves to 200 new daytime leaves -> Stop triggers count run!
    const tid1 = [...engine.tasks.keys()][0];
    engine.tasks.get(tid1).state = "done";
    rows = [...rows, ...makeLeaves(200, { baseMs: Date.now() - 10_000, startSeq: 500 })];

    const stopRes = await runHookScript(
      "hooks/scripts/capture.js",
      { session_id: "s-count", prompt_id: "prompt-A", transcript_path: FIXTURE, cwd: box.home, hook_event_name: "Stop" },
      box.env,
    );
    assert.equal(stopRes.code, 0);
    assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 2);
  } finally {
    await engine.close();
  }
});

test("consolidate_auto=false and missing strategy in /status suppress automatic consolidation", async () => {
  const baseMs = 1_765_440_000_000;
  const rows = makeLeaves(205, { baseMs, startSeq: 1 });
  const engine = await startFakeEngine({ transport: "fetch", memoriesFn: () => rows });
  const client = createClient({ url: engine.url, key: KEY, fetchImpl: engine.fetchImpl });

  const disabledBox = sandbox({ url: engine.url, key: KEY, plugin: { consolidate_auto: false } });
  const disabledCfg = loadConfig(disabledBox.env);
  const r1 = await maybeConsolidate(client, disabledCfg, { mode: "capture", subjectId: "alice", now: baseMs + 5000 });
  assert.equal(r1.triggered, false);
  assert.equal(r1.reason, "disabled");

  const enabledBox = sandbox({ url: engine.url, key: KEY });
  const enabledCfg = loadConfig(enabledBox.env);
  const r2 = await maybeConsolidate(client, enabledCfg, {
    mode: "capture",
    subjectId: "alice",
    engineStatus: { ok: true, strategies: ["chat.baseline", "agent_memory.extract"] },
    now: baseMs + 5000,
  });
  assert.equal(r2.triggered, false);
  assert.equal(r2.reason, "strategy_unavailable");
  assert.equal(engine.only("POST", "/api/v3/memories/consolidate").length, 0);
});

function triggerFixture() {
  const box = sandbox({ url: "http://localhost:9123", key: KEY, plugin: { consolidate_check_interval_ms: 0 } });
  const cfg = loadConfig(box.env);
  const now = Date.now();
  const rows = makeLeaves(200, { baseMs: now - 1000, types: ["state"] }).reverse();
  const calls = [];
  const client = {
    async listMemories({ type }, signal) {
      calls.push({ type, signal });
      return { items: type === "state" ? rows : [] };
    },
    async consolidate(body, signal) {
      calls.push({ type: "post", body, signal });
      return { task_ids: ["task"] };
    },
  };
  const tick = (at = now) => maybeConsolidate(client, cfg, { subjectId: "alice", now: at });
  return { cfg, now, client, calls, tick, file: consolidateStatePath(cfg) };
}

test("unreadable or damaged consolidation state never becomes a fresh write", async (t) => {
  for (const data of ["{", "{}", '{"connections":[]}', '{"connections":{"bad":42}}']) {
    const { file, tick, calls } = triggerFixture();
    fs.writeFileSync(file, data);
    assert.equal((await tick()).reason, "storage_unavailable");
    assert.equal(fs.readFileSync(file, "utf8"), data);
    assert.equal(calls.length, 0);
  }
  const { cfg, file, tick, calls } = triggerFixture();
  mutateConsolidationEntry(cfg, () => ({ lastWatermarkId: "previous" }));
  const before = fs.readFileSync(file, "utf8");
  const read = fs.readFileSync;
  let failed = false;
  t.mock.method(fs, "readFileSync", (target, ...args) => {
    if (target === file && !failed) {
      failed = true;
      throw Object.assign(new Error("simulated read failure"), { code: "EIO" });
    }
    return read(target, ...args);
  });
  assert.equal((await tick()).reason, "storage_unavailable");
  assert.equal((await tick()).reason, "storage_backoff");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(calls.length, 0);
});

test("concurrent hooks share counting and posting, expired owners cannot overwrite successors", async () => {
  const { cfg, tick, calls, now, client, file } = triggerFixture();
  let resolve;
  client.consolidate = () => new Promise(r => { resolve = r; });
  const pending = tick();
  await new Promise(r => setImmediate(r));
  assert.equal(fs.existsSync(file + ".lock"), false);
  assert.equal((await tick(now + 1)).reason, "in_flight");
  assert.equal(calls.length, 3);
  client.consolidate = async () => ({ task_ids: ["fresh"] });
  assert.equal((await tick(now + 60_000)).triggered, true);
  resolve({ task_ids: ["late"] });
  assert.equal((await pending).reason, "lost_reservation");
  assert.equal(readConsolidationEntry(cfg).pendingTaskId, "fresh");
});

test("task lookup, counting and submission use independent budgets and follow continuations", async () => {
  const { cfg, tick, calls, now, client } = triggerFixture();
  mutateConsolidationEntry(cfg, () => ({ pendingTaskId: "prior", pendingSince: "2000-01-01T00:00:00Z" }));
  client.getTask = async id => ({ state: "done", next_task: id === "prior" ? "tail" : null });
  assert.equal((await tick()).reason, "in_flight");
  assert.equal(readConsolidationEntry(cfg).pendingTaskId, "tail");
  assert.equal(readConsolidationEntry(cfg).lastConsolidatedAt, undefined);
  let lookup;
  client.getTask = async (_, signal) => { lookup = signal; return { state: "done" }; };
  assert.equal((await tick(now + 1)).triggered, true);
  assert.equal(new Set([lookup, calls[0].signal, calls.at(-1).signal]).size, 3);
  assert.equal(calls.at(-1).body.since, "2000-01-01T00:00:00Z");
});

test("a terminal receipt preserves same-millisecond writes and ignores intermediate results", async () => {
  const { cfg, tick, calls, client, now } = triggerFixture();
  const ms = now - 1000;
  const through = makeUuidv7(ms, 0);
  mutateConsolidationEntry(cfg, () => ({ pendingTaskId: "page", pendingWatermarkId: makeUuidv7(ms - 1) }));
  client.getTask = async id => id === "page"
    ? { state: "done", next_task: "tail", result: { consolidated_through: makeUuidv7(now) } }
    : { state: "done", result: { consolidated_through: through } };
  assert.equal((await tick()).reason, "in_flight");
  assert.equal(readConsolidationEntry(cfg).lastWatermarkId, undefined);
  assert.equal((await tick(now + 1)).count, 200);
  assert.equal(readConsolidationEntry(cfg).lastWatermarkId, through);
  assert.equal(calls.at(-1).body.since, new Date(ms).toISOString());
});

test("invalid coverage keeps the pending task and leaves the watermark alone", async () => {
  const { cfg, tick, calls, client } = triggerFixture();
  mutateConsolidationEntry(cfg, () => ({ pendingTaskId: "last" }));
  client.getTask = async () => ({ state: "done", result: { consolidated_through: "invalid" } });
  assert.equal((await tick()).reason, "error");
  const entry = readConsolidationEntry(cfg);
  assert.equal(entry.pendingTaskId, "last");
  assert.equal(entry.lastWatermarkId, undefined);
  assert.equal(calls.length, 0);
});

test("malformed receipts and timeouts back off without inventing a completed watermark", async () => {
  for (const receipt of [null, {}, { task_ids: [] }, { task_ids: [""] }, { task_ids: [1] }, "timeout"]) {
    const { cfg, tick, client, now } = triggerFixture();
    client.consolidate = async () => {
      if (receipt === "timeout") throw new Error("timeout");
      return receipt;
    };
    assert.equal((await tick()).reason, "error");
    const entry = readConsolidationEntry(cfg);
    assert.equal(entry.lastConsolidatedAt, undefined);
    assert.equal(entry.lastWatermarkId, undefined);
    assert.equal((await tick(now + 1)).reason, "backoff");
    assert.equal((await tick(entry.retryAt + 1)).reason, "error");
    assert.equal(readConsolidationEntry(cfg).failures, 2);
  }
});

test("a stuck optional profile never consumes the enclosing search budget", async () => {
  const { readProfile } = await import("../hooks/scripts/lib/recall.js");
  const hook = new AbortController();
  let profile;
  const client = { getProfile(signal) { profile = signal; return new Promise(() => {}); } };
  const guard = setTimeout(() => hook.abort(), 2000);
  try {
    assert.equal(await readProfile(client, hook.signal, 15), null);
    assert.equal(profile.aborted, true);
    assert.equal(hook.signal.aborted, false);
    assert.deepEqual(await readProfile({ getProfile: async () => ["fast"] }, hook.signal), ["fast"]);
  } finally { clearTimeout(guard); }
});

test("cancellation during a paginated count stops before another page or trigger", async () => {
  const abort = new AbortController();
  let reads = 0;
  const client = {
    async listMemories({type}) {
      if (type !== "state") return {items: []};
      reads++;
      abort.abort();
      return {items: [], next_cursor: "more"};
    },
  };
  await assert.rejects(countNewLeaves(client, {
    subjectId: "alice", watermark: {}, cap: 200, signal: abort.signal,
  }), {name: "AbortError"});
  assert.equal(reads, 1);
});
