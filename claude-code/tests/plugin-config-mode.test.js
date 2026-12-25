// P0 plugin configuration (memory mode, language) and engine capability checks:
// agent_memory-only mode writes mode="work", handles 409 mode conflicts without
// swallowing real project conflicts, scopes recall to the five AgentMemory types,
// disables collab activity / live work / profile, and invalidates status cache
// when connection credentials change.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { readState, updateState } from "../hooks/scripts/lib/state.js";
import { assignSessionProject } from "../hooks/scripts/lib/session-project.js";
import { loadConfig } from "../hooks/scripts/lib/config.js";
import { writeTurn } from "../hooks/scripts/lib/session.js";
import { createClient } from "../hooks/scripts/lib/everos.js";
import { statusCacheKey, validCachedStatus } from "../hooks/scripts/lib/engine-status.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transcript-basic.jsonl");
const ANCHOR = "git_remote=gitlab.com/team/booking";

function repo(remote = "git@gitlab.com:team/booking.git") {
  const dir = tempDir("everos2-p0-repo-");
  execFileSync("git", ["init", "-q", dir]);
  if (remote) execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
  return fs.realpathSync(dir);
}

test("agent_memory mode opens new sessions with mode=work, skips activity, and scopes recall strictly", async () => {
  const engine = await startFakeEngine({
    anchors: { [ANCHOR]: "P" },
    projectNames: { P: "Booking" },
    searchFn: () => ({
      items: [
        { id: "m1", type: "constraint", content: "Never drop migration checks.", source: { subject: "alice", at: "2026-12-08T10:00:00Z" }, why: { route: "constraint", rank: 1 } },
      ],
      collab: [{ type: "item", id: "i1", rank: 1, project_id: "P", item: { kind: "decision", entity: "db", attr: "x", value: "y" } }],
      truncated: null,
      degraded: [],
    }),
    profileFn: () => ({ id: "p1", type: "profile_item", scope: { kind: "subject", id: "u1" }, data: { profile_kind: "user" }, content: "Prefers brief replies." }),
  });
  const cwd = repo();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "en" } });
  try {
    // Capture: creates session with mode="work", skips collab activity report.
    const cap = await runHookScript("hooks/scripts/capture.js", {
      session_id: "s-am", cwd, transcript_path: FIXTURE, prompt_id: "prompt-A", hook_event_name: "Stop",
    }, box.env);
    assert.equal(cap.code, 0);
    assert.equal(engine.sessions.get("s-am").mode, "work");
    assert.equal(engine.sessions.get("s-am").project_id, "P", "project binding is preserved");
    assert.equal(readState(box.dataDir, "s-am").writeMode, "work");
    assert.equal(engine.requests.filter((r) => r.path.includes("/activity")).length, 0, "no collab activity report");

    // Seed live work in state to verify agent_memory mode suppresses it.
    updateState(box.dataDir, "s-am", {
      live: { project: "P", session: "s-am", overlaps: [{ session: "other", name: "Bob", files: ["a.js"] }], candidates: [] },
    });

    // Recall: track="work", five AgentMemory types, no live block/collab/profile.
    const rec = await runHookScript("hooks/scripts/recall.js", {
      session_id: "s-am", cwd, prompt: "should we skip migration checks on hotfixes?", hook_event_name: "UserPromptSubmit",
    }, box.env);
    assert.equal(rec.code, 0);
    const [search] = engine.only("POST", "/api/v3/memories/search");
    assert.equal(search.body.tier, "medium");
    assert.equal(search.body.track, "work");
    assert.deepEqual(search.body.types, ["agent_node", "constraint_context", "state", "constraint", "experience"]);
    assert.equal(search.body.top_k, 100);
    const ctx = rec.json.hookSpecificOutput.additionalContext;
    assert.doesNotMatch(ctx, /Profile:/);
    assert.doesNotMatch(ctx, /Team knowledge/);
    assert.doesNotMatch(ctx, /<everos_live_work>/);

    // SessionEnd skips /activity/end too.
    const end = await runHookScript("hooks/scripts/flush.js", {
      session_id: "s-am", cwd, hook_event_name: "SessionEnd",
    }, box.env);
    assert.equal(end.code, 0);
    assert.equal(engine.requests.filter((r) => r.path.includes("/activity")).length, 0);

    // Switching back to "all" mode seamlessly reuses the existing mode="work" session.
    const capAll = await runHookScript("hooks/scripts/capture.js", {
      session_id: "s-am", cwd, transcript_path: FIXTURE, prompt_id: "prompt-A", hook_event_name: "Stop",
    }, { ...box.env, EVEROS_PLUGIN_MEMORY: "all" });
    assert.equal(capAll.code, 0);
    assert.equal(engine.sessions.get("s-am").mode, "work");
    assert.equal(readState(box.dataDir, "s-am").writeMode, "work");
  } finally { await engine.close(); }
});

test("agent_memory mode resumes an older auto session by re-verifying without mode, and still rejects a real project conflict", async () => {
  const engine = await startFakeEngine({
    anchors: { [ANCHOR]: "P" },
    projects: [
      { id: "P", name: "Booking", access: "member" },
      { id: "Q", name: "Other", access: "member" },
    ],
  });
  const cwd = repo();
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory" } });
  try {
    // Existing auto session in project P: mode="work" gets 409, retry without mode succeeds and records writeMode="auto".
    engine.sessions.set("s-old", { id: "s-old", subject_id: "alice", project_id: "P", agent: "claude-code", mode: "auto", closed_at: null, turns: [], task_id: null });
    const cap = await runHookScript("hooks/scripts/capture.js", {
      session_id: "s-old", cwd, transcript_path: FIXTURE, prompt_id: "prompt-A", hook_event_name: "Stop",
    }, box.env);
    assert.equal(cap.code, 0);
    const opens = engine.only("POST", "/api/v3/sessions");
    assert.equal(opens.length, 2);
    assert.equal(opens[0].body.mode, "work");
    assert.equal(opens[1].body.mode, undefined);
    assert.equal(engine.sessions.get("s-old").turns.length, 5);
    assert.equal(readState(box.dataDir, "s-old").writeMode, "auto");

    // Status separates configured memory=agent_memory from actual session write_mode=auto.
    const st = await runHookScript("hooks/scripts/recall.js", {
      session_id: "s-old", cwd, prompt: "/everos:status", hook_event_name: "UserPromptSubmit",
    }, box.env);
    assert.match(st.json.stopReason, /memory=agent_memory, lang=auto, session write_mode=auto/);

    // Explicit boundProject Q vs existing session in project P: retry without mode STILL 409s and refuses to write.
    engine.sessions.set("s-conflict", { id: "s-conflict", subject_id: "alice", project_id: "P", agent: "claude-code", mode: "auto", closed_at: null, turns: [], task_id: null });
    updateState(box.dataDir, "s-conflict", { destination: "project", boundProject: { id: "Q", name: "Other" }, project: { id: "Q", name: "Other" } });
    const conflict = await runHookScript("hooks/scripts/capture.js", {
      session_id: "s-conflict", cwd, transcript_path: FIXTURE, prompt_id: "prompt-A", hook_event_name: "Stop",
    }, box.env);
    assert.equal(conflict.code, 0);
    assert.equal(engine.sessions.get("s-conflict").turns.length, 0, "project mismatch must not be swallowed");
  } finally { await engine.close(); }
});

test("project assignment honors agent_memory work mode on the next eligible turn", async () => {
  const engine = await startFakeEngine({
    projects: [{ id: "P", name: "Booking", access: "member" }],
  });
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory" } });
  try {
    const res = await runHookScript("hooks/scripts/recall.js", {
      session_id: "s-sync", cwd: box.home, transcript_path: FIXTURE, prompt: "/everos:sync P", hook_event_name: "UserPromptSubmit",
    }, box.env);
    assert.equal(res.code, 0);
    assert.match(res.json.stopReason, /Assign this conversation/);
    const config = loadConfig(box.env);
    const options = { hostSessionId: "s-sync", cwd: box.home, dataDir: config.dataDir, memory: config.memory, debug() {} };
    const result = await assignSessionProject({ ...options, projectId: "P", config });
    assert.equal(result.status, "assigned");
    assert.equal(engine.sessions.size, 0);
    await writeTurn(createClient(config), { ...options, messages: [{ message_id: "m1", role: "user", content: "a later turn" }] });
    assert.equal(engine.sessions.get("s-sync").mode, "work");
    assert.equal(readState(box.dataDir, "s-sync").writeMode, "work");
  } finally { await engine.close(); }
});

test("cached engine status invalidates when URL, profile, subject, or key changes", () => {
  const a = { url: "http://127.0.0.1:8200", profile: "default", subject: "alice", key: "evk_1" };
  const state = { engineStatus: { key: statusCacheKey(a), ok: true, tracks: { work: "medium" }, strategies: [] } };
  assert.ok(validCachedStatus(state, a));
  assert.equal(validCachedStatus(state, { ...a, url: "http://127.0.0.1:8201" }), null);
  assert.equal(validCachedStatus(state, { ...a, profile: "work" }), null);
  assert.equal(validCachedStatus(state, { ...a, subject: "bob" }), null);
  assert.equal(validCachedStatus(state, { ...a, key: "evk_2" }), null);
});
