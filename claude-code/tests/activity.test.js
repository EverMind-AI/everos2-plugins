import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { readState, updateState } from "../hooks/scripts/lib/state.js";
import { gitWork } from "../hooks/scripts/lib/activity.js";
import { renderLive, LIVE_OPEN } from "../hooks/scripts/lib/render.js";
import { AGENT_NAME } from "../hooks/scripts/lib/constants.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transcript-basic.jsonl");
const REMOTE = "git@gitlab.com:example/team/platform/demo.git";
const ANCHOR = "git_remote=gitlab.com/example/team/platform/demo";

function repo() {
  const dir = fs.realpathSync(tempDir("everos2-repo-"));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", REMOTE);
  git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "start");
  git("checkout", "-q", "-b", "demo-v3");
  fs.writeFileSync(path.join(dir, "notes.md"), "draft\n");
  return dir;
}

test("a checkout's work: its branch, where it started, and the files changed, untracked included", () => {
  const dir = repo();
  const work = gitWork(dir);
  assert.equal(work.branch, "demo-v3");
  assert.match(work.base_sha, /^[0-9a-f]{40}$/);
  assert.deepEqual(work.paths, ["notes.md"]);
  assert.equal(gitWork(fs.realpathSync(tempDir("not-a-repo-"))), null);
});

test("a stored turn reports the session's activity to its project, and keeps the answer for the next recall", async () => {
  const engine = await startFakeEngine({
    anchors: { [ANCHOR]: "desktop" },
    activityFn: () => ({
      overlaps: [{ session: "s9", kind: "file", files: ["notes.md"], component: null, same_person: false, subject_id: "bob", name: "Bob", agent: "codex", branch: "fix", intent: "fix the notes", last_seen_at: new Date().toISOString() }],
      candidates: [{ id: "t1", name: "Record the onboarding demo", status: "in_progress", assignee: "Bob", holder: null }],
    }),
  });
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = repo();
  try {
    const stdin = { session_id: "s1", prompt_id: "prompt-A", transcript_path: FIXTURE, cwd, hook_event_name: "Stop" };
    const { code } = await runHookScript("hooks/scripts/capture.js", stdin, box.env);
    assert.equal(code, 0);
    const [report] = engine.only("POST", "/api/v3/collab/projects/desktop/activity");
    assert.equal(report.body.session, "s1");
    assert.equal(report.body.agent, AGENT_NAME);
    assert.equal("intent" in report.body, false);
    assert.equal(report.body.branch, "demo-v3");
    assert.deepEqual(report.body.paths, ["notes.md"]);
    const state = readState(box.dataDir, "s1");
    assert.equal(state.live.project, "desktop");
    assert.equal(state.live.candidates[0].id, "t1");
    assert.equal(state.live.overlaps[0].name, "Bob");
  } finally { await engine.close(); }
});

test("a late project response cannot repopulate activity after recording is disabled", async t => {
  const engine = await startFakeEngine({
    anchors: { [ANCHOR]: "desktop" },
    activityFn() {
      updateState(box.dataDir, "s1", { upload: false, privacyGen: 1 });
      return { candidates: [{ id: "t1", name: "Pre-switch work" }] };
    },
  });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  await runHookScript("hooks/scripts/capture.js", {
    session_id: "s1", prompt_id: "prompt-A", transcript_path: FIXTURE, cwd: repo(), hook_event_name: "Stop",
  }, box.env);
  assert.equal(engine.only("POST", "/api/v3/collab/projects/desktop/activity").length, 1);
  const state = readState(box.dataDir, "s1");
  assert.equal(state.upload, false);
  assert.equal(state.live, undefined);
});

test("a session in no project reports nothing", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const stdin = { session_id: "s1", prompt_id: "prompt-A", transcript_path: FIXTURE, cwd: repo(), hook_event_name: "Stop" };
    await runHookScript("hooks/scripts/capture.js", stdin, box.env);
    assert.equal(engine.requests.filter((r) => r.path.includes("/activity")).length, 0);
  } finally { await engine.close(); }
});

test("the session's end ends its activity", async () => {
  const engine = await startFakeEngine({ anchors: { [ANCHOR]: "desktop" } });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    updateState(box.dataDir, "s1", { project: { id: "desktop", name: "desktop" } });
    await runHookScript("hooks/scripts/flush.js", { session_id: "s1", hook_event_name: "SessionEnd" }, box.env);
    const [end] = engine.only("POST", "/api/v3/collab/projects/desktop/activity/end");
    assert.deepEqual(end.body, { session: "s1" });
  } finally { await engine.close(); }
});

test("the team's live work is told once per change, with how to take a task that looks like this session's", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    updateState(box.dataDir, "s1", {
      live: {
        project: "desktop",
        session: "s1",
        overlaps: [],
        candidates: [{ id: "t1", name: "Record the onboarding demo", status: "in_progress", assignee: "Bob", holder: { session: "s9", name: "Bob", agent: "codex", last_seen_at: new Date().toISOString() } }],
      },
    });
    const ask = { session_id: "s1", prompt: "let me record the onboarding demo video", cwd: box.home, hook_event_name: "UserPromptSubmit" };
    const first = await runHookScript("hooks/scripts/recall.js", ask, box.env);
    const context = first.json.hookSpecificOutput.additionalContext;
    assert.ok(context.includes(LIVE_OPEN));
    assert.match(context, /"Record the onboarding demo" \(task t1, status in_progress, assigned to Bob; being worked on now by Bob's codex \(just now\)\)/);
    assert.match(context, /task tool with \{action: "update", id, status: "in_progress", session: "s1"\}/);
    const again = await runHookScript("hooks/scripts/recall.js", ask, box.env);
    assert.equal(again.stdout, "");
  } finally { await engine.close(); }
});

test("nothing live means no live block", () => {
  assert.equal(renderLive(null), null);
  assert.equal(renderLive({ overlaps: [], candidates: [] }), null);
});

test("an existing session keeps its project but never reports a different checkout's files", async t => {
  const engine = await startFakeEngine({ anchors: { [ANCHOR]: "desktop", "git_remote=example.org/other": "other" } });
  t.after(() => engine.close());
  const box = sandbox({ url:engine.url, key:KEY });
  const cwd = repo();
  const stop = () => runHookScript("hooks/scripts/capture.js", {
    session_id:"s1", prompt_id:"prompt-A", transcript_path:FIXTURE, cwd, hook_event_name:"Stop",
  }, box.env);
  await stop();
  const reports = () => engine.only("POST", "/api/v3/collab/projects/desktop/activity");
  assert.deepEqual(reports()[0].body.paths, ["notes.md"]);
  execFileSync("git", ["-C", cwd, "remote", "set-url", "origin", "https://example.org/other.git"]);
  fs.writeFileSync(path.join(cwd, "other.md"), "other");
  await stop();
  assert.equal(engine.sessions.get("s1").project_id, "desktop");
  for (const { body } of reports().slice(1)) {
    assert.deepEqual(body.paths, []);
    assert.equal(body.branch, null);
    assert.equal(body.base_sha, null);
  }
  assert.equal(engine.only("POST", "/api/v3/collab/projects/other/activity").length, 0);
});
