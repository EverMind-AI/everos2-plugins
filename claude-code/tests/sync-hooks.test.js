import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { transcript } from "./helpers/sync-transcript.js";
import { readState, updateState } from "../hooks/scripts/lib/state.js";
import { assignSessionProject } from "../hooks/scripts/lib/session-project.js";
import { loadConfig } from "../hooks/scripts/lib/config.js";
import { createClient } from "../hooks/scripts/lib/everos.js";
import { AGENT_NAME, COMMAND_PREFIX } from "../hooks/scripts/lib/constants.js";

async function setup(t, options = {}) {
  const engine = await startFakeEngine(options);
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const history = transcript(box.home);
  const base = { session_id: "sync-hooks", cwd: box.home };
  const run = async (script, input) => {
    const result = await runHookScript(`hooks/scripts/${script}.js`, { ...base, ...input }, box.env);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    return result.json;
  };
  const ask = (prompt, extra = {}) => run("recall", { hook_event_name: "UserPromptSubmit", prompt, ...extra });
  const capture = (id, extra = {}) => run("capture", { hook_event_name: "Stop", prompt_id: id, turn_id: id, transcript_path: history.file, ...extra });
  return { engine, box, history, base, run, ask, capture };
}

test("hook chain: off -> two turns -> on -> new turn sends only the new turn", async (t) => {
  const s = await setup(t);
  await s.ask(`${COMMAND_PREFIX}off`);
  for (const id of ["private-1", "private-2"]) {
    s.history.turn(id);
    await s.ask(`question ${id}`, { turn_id: id });
    await s.capture(id);
  }
  assert.deepEqual(s.engine.requests, []);
  assert.equal(readState(s.box.dataDir, s.base.session_id).transcriptPath, s.history.file, "capture caches even while upload is off");
  await s.ask(`${COMMAND_PREFIX}on`);
  assert.deepEqual(s.engine.requests, []);
  s.history.turn("public");
  await s.capture("public");
  assert.deepEqual(s.engine.sessions.get(s.base.session_id).turns.map((m) => m.content), ["question public", "answer public"]);
});

test("hook chain: sync backfills two off turns from cached Stop path and repeats idempotently", async (t) => {
  const s = await setup(t);
  await s.ask(`${COMMAND_PREFIX}off`);
  for (const id of ["private-1", "private-2"]) {
    s.history.turn(id);
    await s.capture(id);
  }
  s.history.append("sync-command", "user", `${COMMAND_PREFIX}sync`);
  const result = await s.ask(`${COMMAND_PREFIX}sync`, { turn_id: "sync-command" });
  assert.equal(result.continue, false);
  assert.match(result.stopReason, /synced 4 of 4/);
  assert.equal(readState(s.box.dataDir, s.base.session_id).upload, true);
  const first = structuredClone(s.engine.sessions.get(s.base.session_id).turns);
  assert.deepEqual(first.map((m) => m.content), ["question private-1", "answer private-1", "question private-2", "answer private-2"]);
  await s.ask("everos sync");
  assert.deepEqual(s.engine.sessions.get(s.base.session_id).turns, first);
});

test("hook chain: explicit bind in an unbound directory stays in B after changing to A's directory", async (t) => {
  const cwdA = fs.realpathSync(tempDir());
  const s = await setup(t, { anchors: { [`path=${cwdA}`]: "A" }, projects: [
    { id: "A", name: "Project A", access: "member" },
    { id: "B", name: "Project B", access: "member" },
  ] });
  s.history.turn("before");
  await s.ask("everos off");
  await s.run("session-start", { hook_event_name: "SessionStart", transcript_path: s.history.file });
  assert.equal(readState(s.box.dataDir, s.base.session_id).transcriptPath, s.history.file);
  const menu = await s.ask(`${COMMAND_PREFIX}sync 'Project B'`);
  assert.match(menu.stopReason, /Assign this conversation to Project B/);
  const assigned = await assignSessionProject({
    hostSessionId: s.base.session_id, projectId: "B", config: loadConfig(s.box.env), cwd: s.base.cwd,
  });
  assert.equal(assigned.status, "assigned");
  assert.equal(readState(s.box.dataDir, s.base.session_id).upload, false);
  assert.equal(s.engine.sessions.size, 0);
  await s.ask("everos on");
  await s.capture("before", { cwd: cwdA });
  assert.equal(s.engine.sessions.size, 0, "a delayed Stop must not upload the earlier turn");
  s.history.turn("after");
  await s.capture("after", { cwd: cwdA });
  assert.equal(s.engine.sessions.get(s.base.session_id).project_id, "B");
  const turns = s.engine.sessions.get(s.base.session_id).turns;
  assert.deepEqual(turns.map(t => t.content), ["question after", "answer after"]);
  assert.ok(s.engine.only("POST", "/api/v3/sessions").every((r) => r.body.project_id === "B" && !("anchors" in r.body)));
  const start = await s.run("session-start", { hook_event_name: "SessionStart", cwd: cwdA });
  assert.equal(start.systemMessage, undefined);
  assert.match(start.hookSpecificOutput.additionalContext, /EverOS project "Project B"/);
  assert.match((await s.ask("everos status")).stopReason, /collaborative memory in “Project B”/);
});

test("all hook entry points cache transcript paths even when disconnected or upload is off", async () => {
  const box = sandbox({ client: null });
  const session = "cache-only";
  updateState(box.dataDir, session, { upload: false });
  for (const [script, event] of [["session-start", "SessionStart"], ["capture", "Stop"], ["recall", "UserPromptSubmit"]]) {
    const file = `/tmp/${script}-history.jsonl`;
    const result = await runHookScript(`hooks/scripts/${script}.js`, { session_id: session, hook_event_name: event, transcript_path: file, prompt: "everos status" }, box.env);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.equal(readState(box.dataDir, session).transcriptPath, file);
    assert.equal(readState(box.dataDir, session).upload, false);
  }
});

test("hook chain: personal prevents project routing, resumed team rules, and command backfill", async (t) => {
  const cwd = fs.realpathSync(tempDir());
  const s = await setup(t, { anchors: { [`path=${cwd}`]: "P" } });
  s.base.cwd = cwd;
  const before = await s.run("session-start", { hook_event_name: "SessionStart" });
  assert.match(before.hookSpecificOutput.additionalContext, /everos_team_rules/);
  await s.ask("everos off");
  const personal = await s.ask(`${COMMAND_PREFIX}personal`, { turn_id: "personal-command" });
  assert.match(personal.stopReason, /upload remains off.*Cancel any earlier SessionStart teamRules/);
  for (const [id, command] of [["personal-command", `${COMMAND_PREFIX}personal`], ["sync-command", `${COMMAND_PREFIX}sync --personal`]]) {
    s.history.append(id, "user", command);
  }
  s.history.turn("private");
  await s.capture("private");
  assert.equal(s.engine.sessions.size, 0);
  const synced = await s.ask(`${COMMAND_PREFIX}sync --personal`, { turn_id: "sync-command" });
  assert.match(synced.stopReason, /synced 2 of 2.*personal memory/);
  const resumed = await s.run("session-start", { source: "resume", hook_event_name: "SessionStart" });
  assert.match(resumed.hookSpecificOutput.additionalContext, /import-history.*SKILL\.md/);
  assert.doesNotMatch(resumed.hookSpecificOutput.additionalContext, /everos_team_rules|everos_project_overview|Team tasks/);
  assert.equal(resumed.systemMessage, undefined);
  s.history.turn("next");
  await s.capture("next");
  const held = s.engine.sessions.get(s.base.session_id);
  assert.equal(held.project_id, null);
  assert.deepEqual(held.turns.map((m) => m.content), ["question private", "answer private", "question next", "answer next"]);
  assert.ok(s.engine.only("POST", "/api/v3/sessions").every((r) => r.body.anchors.length === 0 && !("project_id" in r.body)));
  assert.equal(s.engine.requests.filter((r) => r.path.includes("/activity")).length, 0);
});

test("hook capture and sync fail closed when a personal identity belongs to a project on the engine", async (t) => {
  const s = await setup(t, { projects: [{ id: "P", name: "Project", access: "member" }] });
  await createClient(loadConfig(s.box.env)).openSession({ id: s.base.session_id, project_id: "P", agent: { name: AGENT_NAME } });
  updateState(s.box.dataDir, s.base.session_id, { destination: "personal", boundProject: undefined, project: null });
  s.history.turn("secret");
  await s.ask("A new authorized turn", { turn_id: "secret", prompt_id: "secret", transcript_path: s.history.file });
  const capture = await runHookScript("hooks/scripts/capture.js", {
    ...s.base, turn_id: "secret", prompt_id: "secret", transcript_path: s.history.file,
  }, s.box.env);
  assert.equal(capture.code, 0);
  assert.match(capture.stderr, /personal mode requires/);
  const sync = await s.ask("everos sync", { transcript_path: s.history.file });
  assert.match(sync.stopReason, /sync failed/);
  assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, 0);
  assert.deepEqual(s.engine.sessions.get(s.base.session_id).turns, []);
});
