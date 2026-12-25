import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeEngine, KEY, deadUrl } from "./helpers/fake-engine.js";
import { runHookScript, sandbox } from "./helpers/run-hook.js";
import { readState, statePath } from "../hooks/scripts/lib/state.js";

const FLUSH = "hooks/scripts/flush.js";
const CAPTURE = "hooks/scripts/capture.js";
const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transcript-basic.jsonl");
const stop = (cwd) => ({ session_id: "s1", prompt_id: "prompt-A", transcript_path: FIXTURE, cwd, hook_event_name: "Stop" });
const end = (event = "SessionEnd") => ({ session_id: "s1", cwd: "/w", hook_event_name: event, reason: "other" });

test("SessionEnd ends the session with an empty end_of_session write and clears wrote", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    await runHookScript(CAPTURE, stop(box.home), box.env);
    const { code, stdout } = await runHookScript(FLUSH, end(), box.env);
    assert.equal(code, 0);
    assert.equal(stdout, "");
    const adds = engine.only("POST", "/api/v3/memories/add");
    assert.deepEqual(adds.at(-1).body, { session_id: "s1", messages: [], end_of_session: true });
    assert.ok(engine.sessions.get("s1").closed_at);
    assert.equal(readState(box.dataDir, "s1").wrote, false);
  } finally { await engine.close(); }
});

test("PreCompact seals the same way; the next turn reopens the session and the next seal is a new task", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const next = path.join(box.home, "next.jsonl");
  fs.writeFileSync(next, [
    fs.readFileSync(FIXTURE, "utf8").trimEnd(),
    JSON.stringify({ type: "user", uuid: "u9", isSidechain: false, promptId: "prompt-B", promptSource: "typed", timestamp: "2026-09-10T11:00:00.000Z", message: { role: "user", content: "after the compaction" } }),
    JSON.stringify({ type: "assistant", uuid: "a9", isSidechain: false, requestId: "req_9", timestamp: "2026-09-10T11:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Still here." }] } }),
  ].join("\n"));
  try {
    await runHookScript(CAPTURE, stop(box.home), box.env);
    await runHookScript(FLUSH, end("PreCompact"), box.env);
    const firstTask = engine.sessions.get("s1").task_id;
    await runHookScript(CAPTURE, { ...stop(box.home), transcript_path: next, prompt_id: "prompt-B" }, box.env);
    assert.equal(engine.sessions.get("s1").closed_at, null, "reopened");
    await runHookScript(FLUSH, end(), box.env);
    assert.deepEqual([...engine.sessions.keys()], ["s1"]);
    assert.equal(engine.sessions.get("s1").turns.length, 7);
    assert.ok(engine.sessions.get("s1").closed_at);
    assert.notEqual(engine.sessions.get("s1").task_id, firstTask);
    assert.equal(engine.only("POST", "/api/v3/memories/add").filter((r) => r.body.end_of_session).length, 2);
  } finally { await engine.close(); }
});

test("a session that received nothing is not sealed (no empty session is made)", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    await runHookScript(FLUSH, end(), box.env);
    assert.equal(engine.requests.length, 0);
    assert.equal(engine.sessions.size, 0);
  } finally { await engine.close(); }
});

test("a seal that fails leaves wrote set, so the next seal tries again", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    await runHookScript(CAPTURE, stop(box.home), box.env);
    engine.setFailAdd((body) => (body.end_of_session ? "fail" : "ok"));
    const { code } = await runHookScript(FLUSH, end(), box.env);
    assert.equal(code, 0);
    assert.equal(readState(box.dataDir, "s1").wrote, true);
  } finally { await engine.close(); }
});

test("an unreachable engine exits 0 silently", async () => {
  const box = sandbox({ url: await deadUrl(), key: KEY });
  fs.mkdirSync(path.dirname(statePath(box.dataDir, "s1")), { recursive: true });
  fs.writeFileSync(statePath(box.dataDir, "s1"), JSON.stringify({ wrote: true }));
  const { code, stdout } = await runHookScript(FLUSH, end(), box.env);
  assert.equal(code, 0);
  assert.equal(stdout, "");
});

test("SessionEnd prunes stale state files; PreCompact does not", async () => {
  const box = sandbox({ client: null });
  const stale = statePath(box.dataDir, "old");
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, "{}");
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);
  await runHookScript(FLUSH, end("PreCompact"), box.env);
  assert.equal(fs.existsSync(stale), true);
  await runHookScript(FLUSH, end("SessionEnd"), box.env);
  assert.equal(fs.existsSync(stale), false);
});
