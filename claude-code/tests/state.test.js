import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  readState, writeState, updateState, claimWarning, rememberPrompt, recordTurnAuth, pruneState, statePath, sessionIdFor,
} from "../hooks/scripts/lib/state.js";
import { tempDir } from "./helpers/run-hook.js";

test("an absent or corrupt state file reads as the empty state: uploaded, attached, project not known", () => {
  const dir = tempDir();
  assert.deepEqual(readState(dir, "s"), { wrote: false, warned: false, recalls: 0, prompts: {}, upload: true, destination: "auto" });
  fs.mkdirSync(path.dirname(statePath(dir, "s")), { recursive: true });
  fs.writeFileSync(statePath(dir, "s"), "{not json");
  assert.equal(readState(dir, "s").wrote, false);
});

test("updates survive a reread, sessions are separate, the file is 0600", () => {
  const dir = tempDir();
  updateState(dir, "a", { wrote: true, recalls: 2 });
  assert.equal(readState(dir, "a").recalls, 2);
  assert.equal(readState(dir, "b").recalls, 0);
  assert.equal(fs.statSync(statePath(dir, "a")).mode & 0o777, 0o600);
});

test("engine session ids: UUIDs pass as they are, anything else becomes a digest", () => {
  const uuid = "0d6c5b1e-9f1e-4f55-a1b4-6a8f0d2a1c3e";
  assert.equal(sessionIdFor(uuid), uuid);
  const odd = sessionIdFor("../../etc/passwd");
  assert.match(odd, /^h[0-9a-f]{40}$/);
  assert.notEqual(sessionIdFor("a/b"), sessionIdFor("a_b"));
  assert.match(sessionIdFor("x".repeat(80)), /^[A-Za-z0-9_-]{1,64}$/);
});

test("a session id with path separators cannot escape the data directory", () => {
  const dir = tempDir();
  assert.ok(statePath(dir, "../../evil").startsWith(path.join(dir, "state")));
});

test("claimWarning fires exactly once per session and keeps the rest", () => {
  const dir = tempDir();
  updateState(dir, "s", { recalls: 1 });
  assert.equal(claimWarning(dir, "s"), true);
  assert.equal(claimWarning(dir, "s"), false);
  assert.equal(readState(dir, "s").recalls, 1);
});

test("remembered prompts are bounded, oldest evicted", () => {
  const dir = tempDir();
  for (let i = 0; i < 25; i += 1) rememberPrompt(dir, "s", `t${i}`, `prompt ${i}`);
  const prompts = readState(dir, "s").prompts;
  assert.equal(Object.keys(prompts).length, 20);
  assert.equal(prompts.t0, undefined);
  assert.equal(prompts.t24, "prompt 24");
});

test("pruneState deletes files older than the ttl and keeps fresh ones", () => {
  const dir = tempDir();
  updateState(dir, "old", {});
  updateState(dir, "new", {});
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  fs.utimesSync(statePath(dir, "old"), old, old);
  assert.equal(pruneState(dir), 1);
  assert.equal(fs.existsSync(statePath(dir, "new")), true);
});

test("a state directory that cannot be written degrades instead of throwing", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "state"), "a file where the directory should be");
  assert.doesNotThrow(() => updateState(dir, "s", { wrote: true }));
  assert.equal(readState(dir, "s").wrote, false);
});

test("destination survives reload independently of upload, with only legacy explicit bindings migrated", () => {
  const dir = tempDir();
  for (const destination of ["auto", "personal", "project"]) {
    for (const upload of [true, false]) {
      writeState(dir, "s", { destination, upload, extra: "not state" });
      assert.equal(readState(dir, "s").destination, destination);
      assert.equal(readState(dir, "s").upload, upload);
      assert.equal(readState(dir, "s").extra, undefined);
    }
  }
  for (const raw of [{}, { project: null }, { boundProject: { id: "" } }, { destination: "invalid" }]) {
    writeState(dir, "s", raw);
    assert.equal(readState(dir, "s").destination, "auto");
  }
  writeState(dir, "s", { boundProject: { id: "P", name: "Project" } });
  assert.equal(readState(dir, "s").destination, "project");
});

test("a pre-session personal lock survives pruning without wrote or engine identity", () => {
  const dir = tempDir();
  writeState(dir, "personal", { destination: "personal" });
  writeState(dir, "auto", { destination: "auto", project: null });
  writeState(dir, "unused", { destination: "auto" });
  for (const id of ["personal", "auto", "unused"]) fs.utimesSync(statePath(dir, id), new Date(0), new Date(0));
  assert.equal(pruneState(dir), 1);
  assert.equal(fs.existsSync(statePath(dir, "personal")), true);
  assert.equal(readState(dir, "personal").destination, "personal");
  assert.equal(readState(dir, "personal").wrote, false);
  assert.equal(readState(dir, "personal").engineSessionId, undefined);
  assert.equal(fs.existsSync(statePath(dir, "unused")), false);
  assert.equal(fs.existsSync(statePath(dir, "auto")), true);
  assert.equal(readState(dir, "auto").project, null);
});

test("writeState returns true on persistence and false on write or rename failure", () => {
  const dir = tempDir();
  assert.equal(writeState(dir, "s", { destination: "personal" }), true);
  assert.equal(readState(dir, "s").destination, "personal");
  const blocked = tempDir();
  fs.writeFileSync(path.join(blocked, "state"), "not a directory");
  assert.equal(writeState(blocked, "s", { destination: "personal" }), false);
  const rename = tempDir();
  fs.mkdirSync(statePath(rename, "s"), { recursive: true });
  assert.equal(writeState(rename, "s", { destination: "personal" }), false);
  assert.deepEqual(fs.readdirSync(path.dirname(statePath(rename, "s"))), ["s.json"], "a failed rename leaves no temp file");
});

test("cleanup cannot forget a blocked or pending recording decision", () => {
  const dir = tempDir();
  for (const [sid, fields] of [
    ["blocked", { initialProject: null, personalCheck: "blocked" }],
    ["pending", { initialProject: null, personalCheck: ["a".repeat(64)] }],
    ["conflict", { initialProject: "A", autoPaused: true }],
    ["switched", { savedConnections: { previous: { initialProject: null, personalCheck: "blocked" } } }],
  ]) {
    updateState(dir, sid, fields);
    fs.utimesSync(statePath(dir, sid), new Date(0), new Date(0));
  }
  assert.equal(pruneState(dir), 0);
  assert.equal(readState(dir, "switched").savedConnections.previous.personalCheck, "blocked");
});

test("a denied turn prevents later automatic compaction from sending its contents", () => {
  const dir = tempDir();
  recordTurnAuth(dir, "saved", "ok", { privacyGen: 0 });
  assert.equal(readState(dir, "saved").hadOffGap, undefined);
  recordTurnAuth(dir, "saved", "blocked", { privacyGen: 0, denied: true });
  recordTurnAuth(dir, "saved", "restored", { privacyGen: 0 });
  assert.equal(readState(dir, "saved").hadOffGap, true);
});

test("a missing host id still blocks later summaries without authorizing a synthetic turn", () => {
  const dir = tempDir();
  recordTurnAuth(dir, "no-id", null, { denied: true });
  const state = readState(dir, "no-id");
  assert.equal(state.hadOffGap, true);
  assert.equal(state.turnAuth, undefined);
});
