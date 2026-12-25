// Explicit destination commands, persistence failures, and upload independence.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setup, failSessionReads, LIVE } from "./helpers/personal.js";
import { assignSessionProject } from "../hooks/scripts/lib/session-project.js";
import { parseCommand } from "../hooks/scripts/lib/commands.js";
import { connectionKey, readState, statePath, writeState } from "../hooks/scripts/lib/state.js";
import { COMMAND_PREFIX } from "../hooks/scripts/lib/constants.js";

test("personal and sync --personal parse in both host forms and the fallback sentence", () => {
  for (const prefix of ["/everos:", "$everos:", "everos "]) {
    assert.deepEqual(parseCommand(`${prefix}personal`), { name: "personal" });
    assert.deepEqual(parseCommand(`${prefix}sync --personal`), { name: "sync", personal: true });
    assert.ok(parseCommand(`${prefix}sync --personal Project`).error);
  }
  assert.deepEqual(parseCommand("[$everos:personal](/Users/alice/skills/personal/SKILL.md)"), { name: "personal" });
  assert.deepEqual(parseCommand("[$everos:sync](/Users/alice/skills/sync/SKILL.md) --personal"), { name: "sync", personal: true });
  assert.ok(parseCommand("[$everos:sync](/Users/alice/skills/sync/SKILL.md) --personal Project").error);
  assert.equal(parseCommand("please make everos personal"), null);
});

test("off -> personal -> on preserves destination and never backfills history", async (t) => {
  const s = await setup(t);
  s.history.turn("private");
  s.patch({ project: { id: "P", name: "Project" }, live: LIVE, liveShown: "old" });
  await s.ask("everos off");
  const result = await s.ask(`${COMMAND_PREFIX}personal`, { transcript_path: s.history.file });
  assert.match(result.stop, /personal mode is active.*upload remains off/);
  assert.match(result.stop, /Cancel any earlier SessionStart teamRules/);
  assert.match(result.stop, /do not use project\/team board or Collab tools/);
  assert.equal(s.state().destination, "personal");
  assert.equal(s.state().upload, false);
  assert.equal(s.state().project, null);
  for (const field of ["boundProject", "live", "liveShown"]) assert.equal(s.state()[field], undefined);
  await s.ask("everos on");
  assert.equal(s.state().destination, "personal");
  assert.equal(s.state().upload, true);
  assert.deepEqual(s.engine.requests.map((r) => [r.method, r.path]), [["GET", "/api/v3/sessions/s1"]]);
  assert.equal(s.engine.sessions.size, 0);
});

for (const existing of [false, true]) {
  test(`personal accepts ${existing ? "an existing personal engine session" : "404"} and keeps upload on`, async (t) => {
    const s = await setup(t);
    if (existing) await s.open();
    // An old explicit local binding does not override the engine's confirmation.
    s.patch({ destination: "project", boundProject: { id: "P", name: "Project" }, live: LIVE });
    const result = await s.ask("everos personal");
    assert.match(result.stop, /personal mode is active.*upload remains on/);
    assert.equal(s.state().destination, "personal");
    assert.equal(s.state().boundProject, undefined);
    assert.equal(s.state().wrote, false);
    assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, 0);
    assert.equal(s.engine.only("POST", "/api/v3/sessions").length, existing ? 1 : 0);
  });
}

for (const command of ["personal", "sync --personal"]) {
  test(`${command} refuses a project binding using the resolved engine identity`, async (t) => {
    const s = await setup(t);
    await s.open("P", "s1-r2");
    s.patch({ upload: false, engineSessionId: "s1-r2" });
    const before = s.state();
    const held = structuredClone(s.engine.sessions.get("s1-r2"));
    const result = await s.ask(`everos ${command}`);
    assert.match(result.stop, /already bound to project P.*Start a new session.*personal.*Console/);
    assert.deepEqual(s.state(), before);
    assert.deepEqual(s.engine.sessions.get("s1-r2"), held);
    assert.equal(s.engine.only("GET", "/api/v3/sessions/s1-r2").length, 1);
    assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, 0);
  });

  for (const error of [401, 403, 409, 410, 500, "network", "timeout", "malformed", "disconnected"]) {
    test(`${command} fails closed on ${error}`, async (t) => {
      const s = await setup(t);
      s.patch({ upload: false, project: null });
      const before = s.state();
      if (error === "disconnected") s.config.key = "";
      else failSessionReads(s, error);
      const result = await s.ask(`everos ${command}`);
      assert.match(result.stop, /not activated|sync failed|not connected/);
      assert.deepEqual(s.state(), before);
      assert.equal(s.engine.sessions.size, 0);
      assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, 0);
    });
  }

  test(`${command} reports a disk failure and never claims activation`, async (t) => {
    const s = await setup(t);
    fs.mkdirSync(s.config.dataDir);
    fs.writeFileSync(path.join(s.config.dataDir, "state"), "not a directory");
    const result = await s.ask(`everos ${command}`);
    assert.match(result.stop, /could not persist.*settings were not saved/);
    assert.doesNotMatch(result.stop, /personal mode is active|now personal-only|synced/);
    assert.equal(s.state().destination, "auto");
    assert.equal(s.engine.sessions.size, 0);
  });
}

test("sync --personal locks personal, enables upload, clears team state and backfills into empty anchors", async (t) => {
  const s = await setup(t);
  s.patch({ upload: false, project: { id: "P", name: "Project" }, live: LIVE, liveShown: "old" });
  s.history.turn("one");
  s.history.turn("two");
  const result = await s.ask("everos sync --personal", { transcript_path: s.history.file });
  assert.match(result.stop, /synced 4 of 4.*personal memory/);
  assert.match(result.stop, /Cancel any earlier SessionStart teamRules/);
  assert.equal(s.state().upload, true);
  assert.equal(s.state().destination, "personal");
  assert.equal(s.state().live, undefined);
  assert.equal(s.state().liveShown, undefined);
  assert.deepEqual(s.engine.requests.map(r => [r.method, r.path]), [
    ["GET", "/api/v3/sessions/s1"],
    ["GET", "/api/v3/me"],
    ["POST", "/api/v3/sessions"],
    ["POST", "/api/v3/memories/add"],
  ], "verify the destination, permission and identity without looking up --personal as a project");
  assert.ok(
    s.engine.only("GET", "/api/v3/me").some((r) => (r.query.include ?? "").split(",").includes("assistant_scope")),
    "assistant_scope must be verified via merged GET /me",
  );
  const open = s.engine.only("POST", "/api/v3/sessions")[0].body;
  assert.deepEqual(open.anchors, []);
  assert.equal("project_id" in open, false);
  assert.equal("parent_session_id" in open, false);
  assert.equal(s.engine.sessions.get("s1").project_id, null);
  assert.deepEqual(s.engine.sessions.get("s1").turns.map((m) => m.content), ["question one", "answer one", "question two", "answer two"]);
  await s.ask("everos sync");
  assert.equal(s.engine.sessions.get("s1").turns.length, 4, "repeats are deduplicated");
});

test("sync <project> refuses a local personal lock without any engine request or state mutation", async (t) => {
  const s = await setup(t);
  await s.ask("everos personal");
  await s.ask("everos off");
  const before = fs.readFileSync(statePath(s.config.dataDir, "s1"), "utf8");
  const count = s.engine.requests.length;
  assert.match((await s.ask("everos sync P")).stop, /locked to personal.*Start a new session/);
  assert.equal(fs.readFileSync(statePath(s.config.dataDir, "s1"), "utf8"), before);
  assert.equal(s.engine.requests.length, count);
});

test("sync <project> checks persistence before sending history", async (t) => {
  const s = await setup(t);
  fs.mkdirSync(s.config.dataDir);
  fs.writeFileSync(path.join(s.config.dataDir, "state"), "not a directory");
  s.history.turn("local");
  assert.match((await s.ask("everos sync P", { transcript_path: s.history.file })).stop, /could not persist/);
  assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, 0);
  assert.equal(s.state().boundProject, undefined);
});

test("status reports upload, destination and manual versus automatic resolution", async (t) => {
  const s = await setup(t);
  const cases = [
    [{ destination: "personal", project: null }, /destination: personal \(manually locked\)/],
    [{ destination: "project", boundProject: { id: "P", name: "Project" } }, /destination: project Project \(manually locked\)/],
    [{ destination: "auto", project: { id: "P", name: "Project" } }, /destination: project Project \(auto-resolved\)/],
    [{ destination: "auto", initialProject: null, project: null, autoConfirmed: true }, /destination: personal \(auto-resolved/],
    [{ destination: "auto" }, /destination: unbound\/auto \(not resolved\)/],
  ];
  for (const upload of [true, false]) {
    for (const [state, expected] of cases) {
      assert.equal(writeState(s.config.dataDir, "s1", { ...state, upload }), true);
      const result = await s.ask("everos status");
      assert.match(result.stop, new RegExp(`upload is ${upload ? "on" : "off"}`));
      if (!upload) {
        assert.match(result.stop, expected);
        continue;
      }
      assert.match(result.stop, /Personal memory outside projects is on/);
      assert.equal(result.stop.includes("You chose this conversation"), state.destination !== "auto");
      const project = state.boundProject ?? state.project;
      assert.match(result.stop, project ? /collaborative memory in “Project”/
        : project === null ? /This folder is outside team projects/
        : /Collaborative memory is on for 1 project/);
    }
  }
  assert.deepEqual(s.engine.requests.map(r => [r.method, r.path]), cases.flatMap(([state]) => [
    ["GET", "/api/v3/status"], ["GET", "/api/v3/me"], ["GET", "/api/v3/me/assistant-scope"],
    ...(state.destination === "auto" && "project" in state ? [["GET", "/api/v3/sessions/s1"]] : []),
  ]));
});

test("status does not call an unverified legacy null a personal session", async (t) => {
  const s = await setup(t);
  for (const state of [{ project: null }, { initialProject: null }]) {
    assert.equal(writeState(s.config.dataDir, "s1", { destination: "auto", upload: true, ...state }), true);
    const { stop } = await s.ask("everos status");
    assert.match(stop, /Could not match this folder to a project/);
    assert.doesNotMatch(stop, /This folder is outside team projects|Local upload is on/);
  }
  assert.deepEqual(s.engine.requests.map(r => [r.method, r.path]), [1, 2].flatMap(() => [
    ["GET", "/api/v3/status"], ["GET", "/api/v3/me"], ["GET", "/api/v3/me/assistant-scope"],
  ]));
});

test("status never displays the previous connection's project while paused", async (t) => {
  const s = await setup(t);
  s.patch({
    connKey: connectionKey(s.config), upload: false, destination: "project",
    boundProject: { id: "old", name: "Previous account" },
  });
  s.config.profile = "another";
  const { stop } = await s.ask("everos status");
  assert.match(stop, /upload is off/);
  assert.doesNotMatch(stop, /Previous account/);
  assert.equal(s.engine.requests.length, 0);
});

test("turning uploads off during status cancels the remaining checks", async (t) => {
  const s = await setup(t);
  const checking = s.ask("everos status");
  await s.ask("everos off");
  const { stop } = await checking;
  assert.doesNotMatch(stop, /is allowed|connected as/);
  assert.equal(s.engine.only("GET", "/api/v3/me/assistant-scope").length, 0);
  assert.equal(s.state().upload, false);
});

test("on and off preserve explicit project locks", async (t) => {
  const s = await setup(t);
  const assigned = await assignSessionProject({ ...s.sessionOptions, projectId: "P", config: s.config });
  assert.equal(assigned.status, "assigned");
  for (const command of ["off", "on", "off"]) {
    await s.ask(`everos ${command}`);
    assert.equal(s.state().destination, "project");
    assert.deepEqual(s.state().boundProject, { id: "P", name: "Project" });
    assert.equal(s.state().upload, command === "on");
  }
  assert.equal(readState(s.config.dataDir, "another-session").destination, "auto");
});

test("a switched identity cannot inherit an earlier session or upload its history", async (t) => {
  const first = await setup(t);
  const second = await setup(t);
  first.history.turn("first");
  const request = { ...first.sessionOptions, projectId: "P", config: first.config, transcriptPath: first.history.file };
  assert.equal((await assignSessionProject(request)).status, "assigned");
  const before = first.state();
  // The in-memory transports share a URL. Model a real service switch.
  first.config.url = "https://second.example";
  first.config.profile = "second";
  first.config.fetchImpl = second.config.fetchImpl;
  assert.equal((await assignSessionProject(request)).status, "start_new_session");
  await first.ask("everos sync P", { transcript_path: first.history.file });
  assert.equal(second.engine.requests.length, 0);
  assert.deepEqual(first.state(), before);
  assert.equal(first.engine.sessions.size, 0);
  assert.equal(second.engine.sessions.size, 0);
});
