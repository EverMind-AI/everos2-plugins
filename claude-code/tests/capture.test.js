import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakeEngine, KEY, deadUrl } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { readState } from "../hooks/scripts/lib/state.js";

const SCRIPT = "hooks/scripts/capture.js";
const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transcript-basic.jsonl");
const REMOTE = "git@gitlab.com:example/team/platform/demo.git";
const ANCHOR = "git_remote=gitlab.com/example/team/platform/demo";

function repo(remote = REMOTE) {
  const dir = tempDir("everos2-repo-");
  execFileSync("git", ["init", "-q", dir]);
  if (remote) execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
  return fs.realpathSync(dir);
}
const stdin = (cwd, extra = {}) => ({ session_id: "s1", prompt_id: "prompt-A", transcript_path: FIXTURE, cwd, hook_event_name: "Stop", ...extra });

test("a finished turn opens the session in the repository's project, then posts it with message ids", async () => {
  const engine = await startFakeEngine({ anchors: { [ANCHOR]: "desktop" } });
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = repo();
  try {
    const { code, stdout } = await runHookScript(SCRIPT, stdin(cwd), box.env);
    assert.equal(code, 0);
    assert.equal(stdout, "");
    const meWithAnchors = engine.only("GET", "/api/v3/me").filter((r) => (r.query.include ?? "").split(",").includes("anchors"));
    assert.ok(meWithAnchors.length > 0, "anchors should be fetched via merged GET /me");
    assert.equal(engine.only("GET", "/api/v3/projects/desktop").length, 0, "avoid per-project anchor fan-out");
    const opens = engine.only("POST", "/api/v3/sessions");
    assert.equal(opens.length, 1);
    const [open] = opens;
    assert.deepEqual(open.body, { id: "s1", agent: { name: "claude-code" }, project_id: "desktop" });
    assert.equal(open.anchors, undefined, "the local checkout must not leak through the anchors header");
    assert.equal(open.authorization, `Bearer ${KEY}`);
    const [add] = engine.only("POST", "/api/v3/memories/add");
    assert.equal(add.body.session_id, "s1");
    assert.equal(add.body.end_of_session, false);
    assert.deepEqual(add.body.messages.map((m) => m.role), ["user", "assistant", "tool", "tool", "assistant"]);
    assert.deepEqual(add.body.messages.map((m) => m.message_id), ["user:u1", "assistant:a2", "tool:toolu_1", "tool:toolu_2", "assistant:a5"]);
    assert.equal(add.body.messages[0].sender_id, "alice");
    assert.equal(add.body.messages[1].sender_id, "claude-code");
    assert.equal(engine.sessions.get("s1").project_id, "desktop");
    assert.equal(readState(box.dataDir, "s1").wrote, true);
  } finally { await engine.close(); }
});

test("a re-fired Stop for the same prompt stores nothing twice", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    await runHookScript(SCRIPT, stdin(repo()), box.env);
    await runHookScript(SCRIPT, stdin(repo()), box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 2);
    assert.equal(engine.sessions.get("s1").turns.length, 5);
  } finally { await engine.close(); }
});

test("conflicting project anchors pause capture before opening any session", async () => {
  const cwd = repo();
  const engine = await startFakeEngine({
    anchors: { [ANCHOR]: "desktop", [`path=${cwd}`]: "other" },
    // List the path match first so selecting the first project cannot pass.
    projects: [{ id: "other", access: "member" }, { id: "desktop", access: "member" }],
  });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    await runHookScript(SCRIPT, stdin(cwd), box.env);
    const meWithAnchors = engine.only("GET", "/api/v3/me").filter((r) => (r.query.include ?? "").split(",").includes("anchors"));
    assert.ok(meWithAnchors.length > 0, "anchors should be fetched via merged GET /me");
    for (const id of ["other", "desktop"]) {
      assert.equal(engine.only("GET", `/api/v3/projects/${id}`).length, 0, `avoid per-project anchor fan-out for ${id}`);
    }
    const opens = engine.only("POST", "/api/v3/sessions");
    assert.equal(opens.length,0);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length,0);
    assert.equal(engine.sessions.has("s1"),false);
  } finally { await engine.close(); }
});

test("a turn after the session was ended goes into the same session, which reopens", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = repo(null);
  const next = path.join(box.home, "next.jsonl");
  fs.writeFileSync(next, [
    fs.readFileSync(FIXTURE, "utf8").trimEnd(),
    JSON.stringify({ type: "user", uuid: "u9", isSidechain: false, promptId: "prompt-B", promptSource: "typed", timestamp: "2026-09-10T11:00:00.000Z", message: { role: "user", content: "and after the compaction?" } }),
    JSON.stringify({ type: "assistant", uuid: "a9", isSidechain: false, requestId: "req_9", timestamp: "2026-09-10T11:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Same session." }] } }),
  ].join("\n"));
  try {
    await runHookScript(SCRIPT, stdin(cwd), box.env);
    // Ended elsewhere: by a PreCompact or SessionEnd seal, or a seal from another window.
    engine.sessions.get("s1").closed_at = "2026-11-18T00:00:00Z";
    const { code } = await runHookScript(SCRIPT, { ...stdin(cwd), transcript_path: next, prompt_id: "prompt-B" }, box.env);
    assert.equal(code, 0);
    assert.deepEqual([...engine.sessions.keys()], ["s1"]);
    assert.equal(engine.sessions.get("s1").turns.length, 7);
    assert.equal(engine.sessions.get("s1").closed_at, null);
    assert.equal(readState(box.dataDir, "s1").wrote, true);
  } finally { await engine.close(); }
});

test("a session opened earlier by a plain write (409 on open) is still written to", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    engine.sessions.set("s1", { id: "s1", subject_id: "alice", project_id: null, agent: null, closed_at: null, turns: [], task_id: null });
    await runHookScript(SCRIPT, stdin(repo(null)), box.env);
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 1);
    assert.equal(engine.sessions.get("s1").turns.length, 5);
  } finally { await engine.close(); }
});

test("a repeated Stop retries the failed batch with the same ids and skips the committed prefix", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const big = path.join(box.home, "big.jsonl");
  const lines = [JSON.stringify({ type: "user", uuid: "u", isSidechain: false, promptId: "p", promptSource: "typed", timestamp: "2026-09-10T10:00:00.000Z", message: { role: "user", content: "start" } })];
  for (let i = 0; i < 700; i += 1) {
    lines.push(JSON.stringify({ type: "assistant", uuid: `a${i}`, isSidechain: false, requestId: `r${i}`, timestamp: `2026-09-10T10:01:${String(i % 60).padStart(2, "0")}.000Z`, message: { role: "assistant", content: [{ type: "text", text: `line ${i}` }] } }));
  }
  fs.writeFileSync(big, lines.join("\n"));
  const cwd = repo(null);
  try {
    let calls = 0;
    engine.setFailAdd(() => { calls += 1; return calls === 2 ? "fail" : "ok"; });
    await runHookScript(SCRIPT, { session_id: "s1", prompt_id: "p", transcript_path: big, cwd }, box.env);
    assert.equal(engine.sessions.get("s1").turns.length, 500);
    await runHookScript(SCRIPT, { session_id: "s1", prompt_id: "p", transcript_path: big, cwd }, box.env);
    const batches = engine.only("POST", "/api/v3/memories/add").map(r => r.body.messages);
    assert.deepEqual(batches.map(batch => batch.length), [500, 201, 201]);
    assert.deepEqual(batches[2].map(m => m.message_id), batches[1].map(m => m.message_id));
    assert.equal(engine.sessions.get("s1").turns.length, 701);
  } finally { await engine.close(); }
});

test("an unknown prompt id only checks eligibility and never opens or writes a session", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    await runHookScript(SCRIPT, stdin(repo(), { prompt_id: "no-such-prompt" }), box.env);
    assert.ok(engine.requests.length > 0);
    assert.deepEqual(engine.requests.filter(r => r.method !== "GET" && r.path !== "/api/v3/me/recording-check"), []);
  } finally { await engine.close(); }
});

test("a Stop without a prompt id falls back to the last turn in the transcript", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    await runHookScript(SCRIPT, stdin(repo(), { prompt_id: undefined }), box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 1);
  } finally { await engine.close(); }
});

test("not connected, unreachable or refused: exit 0, no output", async () => {
  const engine = await startFakeEngine();
  const cwd = repo();
  try {
    const none = sandbox({ client: null });
    const down = sandbox({ url: await deadUrl(), key: KEY });
    const refused = sandbox({ url: engine.url, key: "evk_wrong" });
    for (const box of [none, down, refused]) {
      const { code, stdout } = await runHookScript(SCRIPT, stdin(cwd), box.env);
      assert.equal(code, 0);
      assert.equal(stdout, "");
      assert.equal(readState(box.dataDir, "s1").wrote, false);
    }
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
  } finally { await engine.close(); }
});

test("EVEROS_URL and EVEROS_KEY override the client configuration", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: await deadUrl(), key: "evk_wrong" });
  try {
    await runHookScript(SCRIPT, stdin(repo()), { ...box.env, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    const [add] = engine.only("POST", "/api/v3/memories/add");
    // A key from the environment is not the saved subject's: the user is labelled generically.
    assert.equal(add.body.messages[0].sender_id, "user");
  } finally { await engine.close(); }
});

test("member-approved plain folder opens a new project session without sending a path or changing the team", async () => {
  const { loadConfig } = await import("../hooks/scripts/lib/config.js");
  const { runWorkspaceTool } = await import("../hooks/scripts/lib/workspace.js");
  const engine = await startFakeEngine({ projects: [{ id: "P", name: "Example Bank", access: "member" }] });
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = fs.realpathSync(tempDir("everos2-docs-"));
  try {
    const config = loadConfig(box.env);
    const options = { config, env: box.env, cwd, sessionId: "setup", ask: async () => 0 };
    const args = { project_id: "P", action: "link_local" };
    const plan = await runWorkspaceTool("everos_project_init", args, options);
    assert.ok(plan.ok, plan.text);
    const done = await runWorkspaceTool("everos_project_init", { ...args, confirm: JSON.parse(plan.text).confirm }, options);
    assert.equal(JSON.parse(done.text).status, "linked", done.text);
    assert.equal(engine.sessions.size, 0);
    await runHookScript(SCRIPT, stdin(cwd), box.env);
    assert.equal(engine.sessions.get("s1")?.project_id, "P");
    assert.equal(engine.sessions.get("s1").turns.length, 5);
    assert.ok(!JSON.stringify(engine.requests).includes(cwd));
    assert.ok(!engine.requests.some(r => r.method !== "GET" && r.path.startsWith("/api/v3/projects/")));
  } finally { await engine.close(); }
});
