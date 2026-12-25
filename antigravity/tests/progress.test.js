import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeCapturedTurn } from "../hooks/scripts/lib/generic-capture.js";
import { readState, updateState } from "../hooks/scripts/lib/state.js";

function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-progress-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const scan = {
    fileId: "42:first", compactions: [],
    turnEnd: new Map([["old", 10], ["new", 20], ["next", 1]]),
  };
  const args = { dataDir, sessionId: "s", transcriptPath: "log", scan, privacyGen: 0 };
  const read = () => readState(dataDir, "s");
  const capture = (turnId, tagged, add = async () => {}) => writeCapturedTurn({ add }, {
    dataDir, hostSessionId: "s", sessionOpened: true,
    guard: { privacyGen: 0, state: read() }, transcriptPath: "log", scan, turnId, tagged,
  });
  const record = (turnId, entryIndex) => capture(turnId, [entry(turnId, entryIndex)]);
  return { args, read, record, capture };
}

function entry(id, entryIndex) {
  return { message: { message_id: id }, entryIndex };
}

test("a delayed Stop cannot displace a newer position or its message anchors", async (t) => {
  const { record, read } = setup(t);
  await record("new", 20);
  await record("old", 10);
  assert.equal(read().lastCommittedEntryIndex, 20);
  assert.equal(read().lastCommittedTurnId, "new");
  assert.deepEqual(read().committedMessageIds, ["new"]);
  assert.deepEqual(read().allowedTurns, ["new", "old"]);
});

test("a rotated log can start below the previous frontier", async (t) => {
  const { args, record, read } = setup(t);
  await record("new", 20);
  args.scan.fileId = "43:second";
  await record("next", 1);
  assert.equal(read().lastCommittedEntryIndex, 1);
  assert.equal(read().lastCommittedTurnId, "next");
  assert.deepEqual(read().committedMessageIds, ["next"]);
});

test("a failed second batch resumes after the confirmed message and commits the missing checkpoint", async (t) => {
  const { args, read, capture } = setup(t);
  const tagged = Array.from({ length: 500 }, (_, i) => entry("m" + i, i));
  args.scan.compactions = [{ id: "cut", entryIndex: 500 }];
  args.scan.turnEnd.set("t", 501);
  tagged.push({ ...entry("cut", 500), compactionId: "cut" }, entry("end", 501));
  let batches = 0;
  const written = await capture("t", tagged, async () => {
    if (++batches === 2) throw new Error("unavailable");
  });
  assert.equal(written, 500);
  assert.equal(read().lastCommittedEntryIndex, 499);
  assert.equal(read().lastCommittedTurnId, undefined);
  assert.equal(read().engineCompactionCount ?? 0, 0);
  assert.deepEqual(read().committedMessageIds, tagged.slice(492, 500).map((t) => t.message.message_id));
  const retried = [];
  await capture("t", tagged, async ({ messages }) => retried.push(...messages.map((m) => m.message_id)));
  assert.deepEqual(retried, ["cut", "end"]);
  assert.equal(read().lastCommittedEntryIndex, 501);
  assert.equal(read().lastCommittedTurnId, "t");
  assert.equal(read().engineCompactionCount, 1);
});

test("switching off during upload stops the next batch and discards obsolete progress", async (t) => {
  const { args, read, capture } = setup(t);
  const tagged = Array.from({ length: 501 }, (_, i) => entry("m" + i, i));
  let batches = 0;
  await capture("t", tagged, async () => {
    batches++;
    updateState(args.dataDir, "s", { upload: false, privacyGen: 1 });
  });
  assert.equal(batches, 1);
  assert.equal(read().upload, false);
  assert.equal(read().lastCommittedEntryIndex, undefined);
  assert.equal(read().wrote, false);
});
