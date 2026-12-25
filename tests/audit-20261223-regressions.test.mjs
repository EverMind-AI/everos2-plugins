import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { startFakeEngine, KEY } from "../claude-code/tests/helpers/fake-engine.js";
import { transcript } from "../claude-code/tests/helpers/sync-transcript.js";
import { recall as ccRecall } from "../claude-code/hooks/scripts/lib/recall.js";
import { lockPathFor as ccLockPathFor, readState as ccReadState, recordTurnAuth as ccRecordTurnAuth, updateState as ccUpdateState } from "../claude-code/hooks/scripts/lib/state.js";
import { configure as configureWorkbuddy } from "../workbuddy/install.mjs";
import { configure as configureQwenwork } from "../qwenwork/install.mjs";
import {
  buildScanFromRaw,
  firstCleanupStartIndex,
  isCleanupTurn,
  scanToTaggedMessages,
  turnToTaggedMessages,
} from "../pi/hooks/scripts/lib/generic-transcript.js";
import { toEverosTurnMessages } from "../pi/hooks/scripts/lib/generic-turn.js";
import everosPiExtension from "../pi/index.js";
import dshPlugin from "../dsh/index.js";
import { EverosPlugin as OpenCodePlugin } from "../opencode/index.js";
import { flashFile, normalizeFlash, normalizeHook } from "../qwenwork/hooks/scripts/lib/flash.mjs";
import { scanTranscript } from "../qwenwork/hooks/scripts/lib/base-transcript.js";
import * as qwenTranscript from "../qwenwork/hooks/scripts/lib/transcript.js";

const PLUGINS_ROOT = fileURLToPath(new URL("../", import.meta.url));
const sqlite = process.getBuiltinModule?.("node:sqlite");
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function makeWorkspaceInviteCode(payload = { u: "https://everos.example", s: "invite-secret-123" }) {
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return `evr-inv-${out}`;
}

function mkTemp(t, prefix = "audit-p1-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runToolGuard(scriptPath, input, env) {
  const res = spawnSync(process.execPath, [scriptPath], {
    env: { PATH: process.env.PATH, ...env },
    input: JSON.stringify(input),
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "", res.stderr);
  return res.stdout.trim() ? JSON.parse(res.stdout) : null;
}

test("B1: failed /everos:sync and /everos:sync --personal roll back upload and personal lock", async (t) => {
  const dir = mkTemp(t, "audit-b1-");
  const engine = await startFakeEngine({ transport: "fetch" });
  t.after(() => engine.close());
  const dataDir = path.join(dir, "state");
  const history = transcript(dir);
  history.turn("t1");
  const config = {
    url: engine.url,
    key: KEY,
    subject: "alice",
    dataDir,
    fetchImpl: engine.fetchImpl,
  };
  const ctx = { config, debug() {} };

  // Case 1a: /everos:sync after /off fails with 410 gone -> upload must roll back to false.
  const sidGone = "b1-sync-gone";
  await ccRecall({ session_id: sidGone, cwd: dir, prompt: "/everos:off" }, ctx);
  assert.equal(ccReadState(dataDir, sidGone).upload, false);
  const goneCfg = {
    ...config,
    fetchImpl: (url, init) => {
      if (url.includes("/sessions")) {
        return Promise.resolve(new Response(JSON.stringify({ error: { code: "session_purged", message: "gone" } }), { status: 410 }));
      }
      return engine.fetchImpl(url, init);
    },
  };
  const goneRes = await ccRecall(
    { session_id: sidGone, cwd: dir, prompt: "/everos:sync", transcript_path: history.file },
    { config: goneCfg, debug() {} },
  );
  assert.match(goneRes.stop, /deleted|已删除/i);
  assert.equal(ccReadState(dataDir, sidGone).upload, false, "failed 410 /sync must roll back upload to false");

  // Case 1b: /everos:sync --personal fails during openSession -> both upload and destination roll back.
  const sidPersonal = "b1-sync-personal-fail";
  await ccRecall({ session_id: sidPersonal, cwd: dir, prompt: "/everos:off" }, ctx);
  assert.equal(ccReadState(dataDir, sidPersonal).upload, false);
  assert.equal(ccReadState(dataDir, sidPersonal).destination, "auto");
  const openFailCfg = {
    ...config,
    fetchImpl: (url, init) => {
      if (init?.method === "POST" && url.includes("/api/v3/sessions")) {
        return Promise.resolve(new Response(JSON.stringify({ error: { code: "unavailable", message: "down" } }), { status: 500 }));
      }
      return engine.fetchImpl(url, init);
    },
  };
  const pRes = await ccRecall(
    { session_id: sidPersonal, cwd: dir, prompt: "/everos:sync --personal", transcript_path: history.file },
    { config: openFailCfg, debug() {} },
  );
  assert.match(pRes.stop, /sync failed/i);
  const afterPersonalFail = ccReadState(dataDir, sidPersonal);
  assert.equal(afterPersonalFail.upload, false, "failed /sync --personal must roll back upload");
  assert.equal(afterPersonalFail.destination, "auto", "failed /sync --personal must roll back destination");

  // Case 1c: /everos:sync refused by protectHistory ("no messages verified") -> upload rolls back to false.
  const sidProtected = "b1-sync-unverified";
  await ccRecall({ session_id: sidProtected, cwd: dir, prompt: "/everos:off" }, ctx);
  ccRecordTurnAuth(dataDir, sidProtected, null, { denied: true, protect: true });
  const protRes = await ccRecall(
    { session_id: sidProtected, cwd: dir, prompt: "/everos:sync", transcript_path: history.file },
    ctx,
  );
  assert.match(protRes.stop, /no messages verified for this connection/i);
  assert.equal(ccReadState(dataDir, sidProtected).upload, false, "refused /sync must roll back upload");

  // Case 1d (Codex [B-6]): deferred upload keeps `upload: false` on disk throughout sync
  // preparation, so even a PERSISTENT lock on noteProject or walSave leaves `upload === false`
  // on disk with zero remote commits and zero rollback writes needed.
  const sidWalFail = "b1-sync-wal-lock";
  await ccRecall({ session_id: sidWalFail, cwd: dir, prompt: "/everos:off" }, ctx);
  const lockFile = ccLockPathFor(dataDir, sidWalFail);
  let lockedOnce = false;
  const walFailCfg = {
    ...config,
    fetchImpl: (url, init) => {
      if (init?.method === "POST" && url.includes("/api/v3/sessions") && !lockedOnce) {
        lockedOnce = true;
        fs.mkdirSync(path.dirname(lockFile), { recursive: true });
        fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      }
      return engine.fetchImpl(url, init);
    },
  };
  try {
    // 1d-i: persistent lock stays held past command return -> upload MUST stay false on disk!
    const walRes = await ccRecall(
      { session_id: sidWalFail, cwd: dir, prompt: "/everos:sync", transcript_path: history.file },
      { config: walFailCfg, debug() {} },
    );
    assert.match(walRes.stop, /sync failed|could not save/i);
    assert.equal(ccReadState(dataDir, sidWalFail).upload, false, "persistent lock during sync prep must keep upload=false on disk");
    assert.equal(ccReadState(dataDir, sidWalFail).syncIntent, undefined);
    assert.equal(engine.only("POST", "/api/v3/memories/add").filter((r) => r.body.session_id === sidWalFail).length, 0);
  } finally {
    try { fs.unlinkSync(lockFile); } catch {}
  }

  // 1d-ii: walSave non-throwing lock timeout with persistent lock (after openSession+noteProject succeed) ->
  // returns plain error string AND upload remains false on disk even without rollback succeeding!
  const { syncHistory: coreSyncHistory } = await import(path.join(PLUGINS_ROOT, "claude-code/hooks/scripts/lib/sync-history.js"));
  const { createClient: ccCreateClient } = await import(path.join(PLUGINS_ROOT, "claude-code/hooks/scripts/lib/memory-api.js"));
  const sidWalDirect = "b1-sync-wal-direct-lock";
  await ccRecall({ session_id: sidWalDirect, cwd: dir, prompt: "/everos:off" }, ctx);
  const walDirectGen = ccReadState(dataDir, sidWalDirect).privacyGen ?? 0;
  const lockDirect = ccLockPathFor(dataDir, sidWalDirect);
  try {
    const directMsg = await coreSyncHistory(
      ccCreateClient(config),
      sidWalDirect,
      { session_id: sidWalDirect, cwd: dir, transcript_path: history.file },
      {
        config,
        debug() {},
        allowDeferredUpload: true,
        onPrepared: () => {
          // Runs AFTER ensureSessionDetail+noteProject succeeded, right BEFORE walSave!
          fs.mkdirSync(path.dirname(lockDirect), { recursive: true });
          fs.writeFileSync(lockDirect, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
        },
      },
      AbortSignal.timeout(5000),
      walDirectGen,
      null,
    );
    assert.match(directMsg, /could not save local session state before sync/i);
    assert.equal(ccReadState(dataDir, sidWalDirect).upload, false, "walSave persistent lock must leave upload=false");
    assert.equal(ccReadState(dataDir, sidWalDirect).syncIntent, undefined);
    assert.equal(engine.only("POST", "/api/v3/memories/add").filter((r) => r.body.session_id === sidWalDirect).length, 0);
  } finally {
    try { fs.unlinkSync(lockDirect); } catch {}
  }

  // Case 1e (Gemini Blocker #6a/#6c): batch-1 failure after walSave must ALSO roll back
  // syncIntent AND re-stamp a live privacyFloor.privacyGen to the post-rollback generation.
  const sidBatch0 = "b1-sync-batch0-intent";
  await ccRecall({ session_id: sidBatch0, cwd: dir, prompt: "/everos:off" }, ctx);
  await ccRecall({ session_id: sidBatch0, cwd: dir, prompt: "/everos:on", transcript_path: history.file }, ctx);
  const preBatch0 = ccReadState(dataDir, sidBatch0);
  assert.ok(preBatch0.privacyFloor, "on should record a live privacyFloor");
  assert.equal(preBatch0.privacyFloor.privacyGen, preBatch0.privacyGen);
  engine.setFailAdd(() => "fail");
  try {
    const b0Res = await ccRecall(
      { session_id: sidBatch0, cwd: dir, prompt: "/everos:sync --personal", transcript_path: history.file },
      ctx,
    );
    assert.match(b0Res.stop, /synced 0 of /i);
    assert.doesNotMatch(b0Res.stop, /This session is now personal-only/i, "rolled-back --personal must not emit PERSONAL_GUIDANCE");
    const afterB0 = ccReadState(dataDir, sidBatch0);
    assert.equal(afterB0.syncIntent, undefined, "batch-1 failure rollback must clear walSave syncIntent");
    assert.equal(afterB0.destination, "auto", "batch-1 failure rollback must revert --personal destination");
    assert.equal(afterB0.privacyFloor?.privacyGen, afterB0.privacyGen, "live privacyFloor must stay aligned with post-rollback privacyGen");
  } finally {
    engine.setFailAdd(null);
  }

  // Case 1f (Codex [B-11] & Gemini Round-2 Blocker #1): 503-message transcript where batch 1
  // commits 500 messages remotely and `wroteSave` hits a TRANSIENT lock timeout that clears
  // BEFORE command exit -> commands.js MUST NOT roll back or delete `syncIntent`, so retrying
  // `/everos:sync` recovers batch-2 compaction (#501) and commits all 503 messages!
  const { spawn } = await import("node:child_process");
  const { userLine, assistantLine, compactBoundary } = await import(
    path.join(PLUGINS_ROOT, "claude-code/tests/helpers/agent-fixtures.js")
  );
  const sidB11 = "b11-wal-transient-lock-503";
  const wal503File = path.join(dir, "wal-b11-503.jsonl");
  const tBase = Date.UTC(2026, 11, 20, 12, 0, 0);
  const walLines = [];
  for (let i = 0; i < 250; i += 1) {
    walLines.push(JSON.stringify(userLine(`b11-u-${i}`, `b11-p-${i}`, `turn ${i}`, tBase + i * 100)));
    walLines.push(JSON.stringify(assistantLine(`b11-a-${i}`, `b11-p-${i}`, `reply ${i}`, tBase + i * 100 + 20)));
  }
  walLines.push(JSON.stringify(compactBoundary("cmp-b11-500", tBase + 300_000)));
  walLines.push(JSON.stringify(userLine("b11-u-tail", "b11-p-tail", "tail question", tBase + 301_000)));
  walLines.push(JSON.stringify(assistantLine("b11-a-tail", "b11-p-tail", "tail answer", tBase + 301_100)));
  fs.writeFileSync(wal503File, `${walLines.join("\n")}\n`);

  const lockB11 = ccLockPathFor(dataDir, sidB11);
  let lockedB11Once = false;
  const b11Cfg = {
    ...config,
    fetchImpl: async (url, init) => {
      const res = await engine.fetchImpl(url, init);
      if (init?.method === "POST" && url.includes("/api/v3/memories/add") && !lockedB11Once) {
        lockedB11Once = true;
        // Batch 1 just succeeded on the engine! Lock for 300ms: longer than wroteSave's
        // 150ms STATE_LOCK_TIMEOUT_MS, shorter than rollbackSync's 1000ms budget!
        fs.mkdirSync(path.dirname(lockB11), { recursive: true });
        fs.writeFileSync(lockB11, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
        const unlocker = spawn(
          process.execPath,
          ["-e", "const fs=require('fs');setTimeout(()=>{try{fs.unlinkSync(process.argv[1])}catch{}},300);", lockB11],
          { stdio: "ignore" },
        );
        unlocker.unref?.();
      }
      return res;
    },
  };
  try {
    const firstB11 = await ccRecall(
      { session_id: sidB11, cwd: dir, prompt: "/everos:sync", transcript_path: wal503File },
      { config: b11Cfg, debug() {} },
    );
    assert.match(firstB11.stop, /synced 500 of 503/i);
    assert.match(firstB11.stop, /could not save local session state/i);
    // Wait until child unlocker has definitely released the lock, then verify syncIntent survived!
    await new Promise((r) => setTimeout(r, 400));
    const midB11 = ccReadState(dataDir, sidB11);
    assert.ok(midB11.syncIntent, "syncIntent MUST survive batch-1 remote commit + transient wroteSave lock timeout");
    assert.ok(midB11.syncIntent.plannedCompactions?.includes("cmp-b11-500"));

    // Retry /everos:sync -> MUST recover batch-2 compaction (#501) and reach 503/503!
    const retryB11 = await ccRecall(
      { session_id: sidB11, cwd: dir, prompt: "/everos:sync", transcript_path: wal503File },
      ctx,
    );
    assert.match(retryB11.stop, /synced 503 of 503/i);
    const b11Turns = engine.sessions.get(sidB11).turns;
    assert.equal(b11Turns.length, 503, "retry must commit all 503 messages including batch-2 compaction");
    const b11Comps = b11Turns.filter((m) => m.role === "compaction");
    assert.equal(b11Comps.length, 1);
    assert.equal(b11Comps[0].message_id, "compaction:cmp-b11-500");
    assert.equal(ccReadState(dataDir, sidB11).syncIntent, undefined);
  } finally {
    try { fs.unlinkSync(lockB11); } catch {}
  }

  // Case 1f-ii (Codex [B-15]): from `/off`, batch 1 commits 500 remotely -> `wroteSave` fails ->
  // `/everos:pause` runs -> explicit `/everos:sync` retry MUST still recover `syncIntent` (503/503 + compaction)!
  const sidB15 = "b15-pause-after-partial-preserves-wal";
  await ccRecall({ session_id: sidB15, cwd: dir, prompt: "/everos:off" }, ctx);
  const lockB15 = ccLockPathFor(dataDir, sidB15);
  let lockedB15Once = false;
  const b15Cfg = {
    ...config,
    fetchImpl: async (url, init) => {
      const res = await engine.fetchImpl(url, init);
      if (init?.method === "POST" && url.includes("/api/v3/memories/add") && !lockedB15Once) {
        lockedB15Once = true;
        fs.mkdirSync(path.dirname(lockB15), { recursive: true });
        fs.writeFileSync(lockB15, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
        const unlocker = spawn(
          process.execPath,
          ["-e", "const fs=require('fs');setTimeout(()=>{try{fs.unlinkSync(process.argv[1])}catch{}},300);", lockB15],
          { stdio: "ignore" },
        );
        unlocker.unref?.();
      }
      return res;
    },
  };
  try {
    const firstB15 = await ccRecall(
      { session_id: sidB15, cwd: dir, prompt: "/everos:sync", transcript_path: wal503File },
      { config: b15Cfg, debug() {} },
    );
    assert.match(firstB15.stop, /synced 500 of 503/i);
    await new Promise((r) => setTimeout(r, 400));
    // User runs /pause while upload is still off: must advance privacyGen WITHOUT wiping syncIntent!
    const pauseB15 = await ccRecall({ session_id: sidB15, cwd: dir, prompt: "/everos:pause" }, ctx);
    assert.match(pauseB15.stop, /already off/i);
    assert.ok(ccReadState(dataDir, sidB15).syncIntent, "/pause on full-off must preserve pending syncIntent");
    // Explicit retry of /everos:sync MUST still recover all 503 messages including compaction #501!
    const retryB15 = await ccRecall(
      { session_id: sidB15, cwd: dir, prompt: "/everos:sync", transcript_path: wal503File },
      ctx,
    );
    assert.match(retryB15.stop, /synced 503 of 503/i);
    const b15Turns = engine.sessions.get(sidB15).turns;
    assert.equal(b15Turns.length, 503);
    assert.equal(b15Turns.filter((m) => m.role === "compaction").length, 1);
  } finally {
    try { fs.unlinkSync(lockB15); } catch {}
  }

  // Case 1g (Codex [B-12]): concurrent `/everos:pause` while deferred-upload `/everos:sync`
  // (started from full `/off`) is in flight MUST advance privacyGen (preserving full-off!)
  // so the in-flight sync aborts with 0 messages uploaded and leaves upload === false.
  const sidB12 = "b12-pause-cancels-deferred-sync";
  await ccRecall({ session_id: sidB12, cwd: dir, prompt: "/everos:off" }, ctx);
  let pausedOnce = false;
  const b12Cfg = {
    ...config,
    fetchImpl: async (url, init) => {
      if (init?.method === "POST" && url.includes("/api/v3/sessions") && !pausedOnce) {
        pausedOnce = true;
        // Concurrent /pause arrives while /sync is opening the session from full /off.
        const pauseRes = await ccRecall({ session_id: sidB12, cwd: dir, prompt: "/everos:pause" }, ctx);
        assert.match(pauseRes.stop, /already off/i);
        assert.equal(ccReadState(dataDir, sidB12).paused, undefined, "pause must not weaken full /off");
      }
      return engine.fetchImpl(url, init);
    },
  };
  const b12SyncRes = await ccRecall(
    { session_id: sidB12, cwd: dir, prompt: "/everos:sync", transcript_path: history.file },
    { config: b12Cfg, debug() {} },
  );
  assert.match(b12SyncRes.stop, /cancelled|stopped/i);
  assert.equal(ccReadState(dataDir, sidB12).upload, false, "concurrent /pause must keep deferred /sync from enabling upload");
  assert.equal(engine.only("POST", "/api/v3/memories/add").filter((r) => r.body.session_id === sidB12).length, 0);

  // Case 1g-ii (Gemini Round-5 Blocker #1): concurrent `/everos:pause` arriving AFTER walSave
  // wrote a brand-new `syncIntent` (and before batch 1 commits remotely, so committedCount === 0)
  // MUST clean up ONLY the orphaned `syncIntent` without clobbering `/pause`, so subsequent
  // `/everos:on` is NOT permanently blocked by `hasPendingSyncIntent`!
  const sidB12Orphan = "b12-pause-after-wal-0commit-cleans-intent";
  await ccRecall({ session_id: sidB12Orphan, cwd: dir, prompt: "/everos:off" }, ctx);
  let pausedAfterWal = false;
  const b12OrphanCfg = {
    ...config,
    fetchImpl: async (url, init) => {
      if (init?.method === "POST" && url.includes("/api/v3/memories/add") && !pausedAfterWal) {
        pausedAfterWal = true;
        // At this point walSave has ALREADY persisted a brand-new syncIntent!
        assert.ok(ccReadState(dataDir, sidB12Orphan).syncIntent, "walSave must have written syncIntent before batch 1");
        const pRes = await ccRecall({ session_id: sidB12Orphan, cwd: dir, prompt: "/everos:pause" }, ctx);
        assert.match(pRes.stop, /already off/i);
        // Simulate structured EverOS 503 rejection (confirmed non-commit) after concurrent /pause.
        return new Response(JSON.stringify({ error: { code: "unavailable", message: "busy" } }), { status: 503 });
      }
      return engine.fetchImpl(url, init);
    },
  };
  const b12OrphanRes = await ccRecall(
    { session_id: sidB12Orphan, cwd: dir, prompt: "/everos:sync", transcript_path: history.file },
    { config: b12OrphanCfg, debug() {} },
  );
  assert.match(b12OrphanRes.stop, /stopped|cancelled|synced 0 of/i);
  const afterOrphan = ccReadState(dataDir, sidB12Orphan);
  assert.equal(afterOrphan.upload, false, "concurrent /pause must keep upload=false");
  assert.equal(afterOrphan.syncIntent, undefined, "0-commit aborted sync must clean up its orphaned syncIntent");
  // Subsequent /on must not inherit an orphaned syncIntent.
  await ccRecall({ session_id: sidB12Orphan, cwd: dir, prompt: "/everos:on", transcript_path: history.file }, ctx);
  assert.equal(ccReadState(dataDir, sidB12Orphan).upload, true);
  assert.equal(ccReadState(dataDir, sidB12Orphan).syncIntent, undefined);

  // Case 1g-iii (Codex [B-20]): batch 1 commits 500 messages on the engine, concurrent `/pause`
  // arrives, AND the HTTP response is dropped over the wire (network error without HTTP status) ->
  // outcome is uncertain (`remoteUncertain === true`), so `syncIntent` MUST be preserved and
  // explicit `/everos:sync` retry recovers all 503/503 messages including compaction #501!
  const sidB20 = "b20-lost-response-preserves-wal";
  await ccRecall({ session_id: sidB20, cwd: dir, prompt: "/everos:off" }, ctx);
  let droppedOnce = false;
  const b20Cfg = {
    ...config,
    fetchImpl: async (url, init) => {
      if (init?.method === "POST" && url.includes("/api/v3/memories/add") && !droppedOnce) {
        droppedOnce = true;
        // Let the engine actually persist batch 1 (500 messages), run concurrent /pause,
        // then throw a network error (no HTTP status) simulating a dropped response!
        await engine.fetchImpl(url, init);
        await ccRecall({ session_id: sidB20, cwd: dir, prompt: "/everos:pause" }, ctx);
        throw new TypeError("socket hang up");
      }
      return engine.fetchImpl(url, init);
    },
  };
  await ccRecall(
    { session_id: sidB20, cwd: dir, prompt: "/everos:sync", transcript_path: wal503File },
    { config: b20Cfg, debug() {} },
  );
  assert.equal(engine.sessions.get(sidB20).turns.length, 500);
  assert.equal(ccReadState(dataDir, sidB20).upload, false, "upload must stay off after /pause + dropped response");
  assert.ok(ccReadState(dataDir, sidB20).syncIntent, "uncertain transport failure must preserve syncIntent");
  const retryB20 = await ccRecall(
    { session_id: sidB20, cwd: dir, prompt: "/everos:sync", transcript_path: wal503File },
    ctx,
  );
  assert.match(retryB20.stop, /synced 503 of 503/i);
  const b20Turns = engine.sessions.get(sidB20).turns;
  assert.equal(b20Turns.length, 503, "retry after lost response must commit all 503 messages including compaction");
  assert.equal(b20Turns.filter((m) => m.role === "compaction").length, 1);

  // Case 1g-iv (Codex [B-20] post-send CONNECTION_CHANGED & proxy non-JSON 503):
  // both have uncertain remote commit outcomes and MUST preserve syncIntent!
  for (const mode of ["post-send-conn-change", "proxy-nonjson-503"]) {
    const sidMode = `b20-${mode}`;
    await ccRecall({ session_id: sidMode, cwd: dir, prompt: "/everos:off" }, ctx);
    let currentFlag = true;
    let triggered = false;
    const modeCfg = {
      ...config,
      isCurrent: () => currentFlag,
      fetchImpl: async (url, init) => {
        if (init?.method === "POST" && url.includes("/api/v3/memories/add") && !triggered) {
          triggered = true;
          const realRes = await engine.fetchImpl(url, init);
          await ccRecall({ session_id: sidMode, cwd: dir, prompt: "/everos:pause" }, ctx);
          if (mode === "post-send-conn-change") {
            currentFlag = false;
            return realRes;
          }
          return new Response("<html>503 Service Unavailable</html>", {
            status: 503,
            headers: { "content-type": "text/html" },
          });
        }
        return engine.fetchImpl(url, init);
      },
    };
    await ccRecall(
      { session_id: sidMode, cwd: dir, prompt: "/everos:sync", transcript_path: wal503File },
      { config: modeCfg, debug() {} },
    );
    assert.equal(engine.sessions.get(sidMode).turns.length, 500);
    assert.ok(ccReadState(dataDir, sidMode).syncIntent, `${mode} must preserve syncIntent`);
    const retryMode = await ccRecall(
      { session_id: sidMode, cwd: dir, prompt: "/everos:sync", transcript_path: wal503File },
      ctx,
    );
    assert.match(retryMode.stop, /synced 503 of 503/i);
    assert.equal(engine.sessions.get(sidMode).turns.length, 503);
    assert.equal(engine.sessions.get(sidMode).turns.filter((m) => m.role === "compaction").length, 1);
  }

  // Case 1h (Codex [B-13]): from `upload: true`, `/everos:sync --personal` hitting a persistent
  // state lock after lockPersonal must NOT falsely promise "upload remains off".
  const sidB13 = "b13-upload-on-personal-lock-warning";
  const lockB13 = ccLockPathFor(dataDir, sidB13);
  let lockedB13Once = false;
  const b13Cfg = {
    ...config,
    fetchImpl: async (url, init) => {
      const res = await engine.fetchImpl(url, init);
      // Lock right after lockPersonal's GET /sessions probe completes and persists destination="personal",
      // when openSession POST /sessions runs (noteProject fails + rollbackSync fails on persistent lock).
      if (init?.method === "POST" && url.includes("/api/v3/sessions") && !lockedB13Once) {
        lockedB13Once = true;
        fs.mkdirSync(path.dirname(lockB13), { recursive: true });
        fs.writeFileSync(lockB13, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      }
      return res;
    },
  };
  try {
    const b13Res = await ccRecall(
      { session_id: sidB13, cwd: dir, prompt: "/everos:sync --personal", transcript_path: history.file },
      { config: b13Cfg, debug() {} },
    );
    assert.doesNotMatch(b13Res.stop, /upload remains off/i, "must never falsely claim upload remains off when preState.upload was true");
    assert.match(b13Res.stop, /upload may still be on/i);
    assert.equal(ccReadState(dataDir, sidB13).upload, true);
  } finally {
    try { fs.unlinkSync(lockB13); } catch {}
  }
});

test("B2: WorkBuddy and QwenWork PreToolUse match and unwrap DeferExecuteTool and qw-builtin_qwenwork_mcp_tool_call", (t) => {
  const home = mkTemp(t, "audit-b2-");
  const wbDir = path.join(home, ".workbuddy-ai");
  const qwDir = path.join(home, ".qwenworkcn");
  assert.equal(configureWorkbuddy("install", path.join(PLUGINS_ROOT, "workbuddy"), wbDir).ok, true);
  assert.equal(configureQwenwork("install", path.join(PLUGINS_ROOT, "qwenwork"), qwDir).ok, true);

  const wbSettings = JSON.parse(fs.readFileSync(path.join(wbDir, "settings.json"), "utf8"));
  const qwSettings = JSON.parse(fs.readFileSync(path.join(qwDir, "settings.json"), "utf8"));
  const wbMatcher = new RegExp(wbSettings.hooks.PreToolUse[0].matcher);
  const qwMatcher = new RegExp(qwSettings.hooks.PreToolUse[0].matcher);
  assert.equal(wbMatcher.test("mcp__everos__memory_search"), true);
  assert.equal(wbMatcher.test("DeferExecuteTool"), true);
  assert.equal(wbMatcher.test("Bash"), false);
  assert.equal(qwMatcher.test("mcp__everos__memory_search"), true);
  assert.equal(qwMatcher.test("qw-builtin_qwenwork_mcp_tool_call"), true);
  assert.equal(qwMatcher.test("Bash"), false);

  const wbGuard = path.join(PLUGINS_ROOT, "workbuddy/hooks/scripts/tool-guard.js");
  const qwGuard = path.join(PLUGINS_ROOT, "qwenwork/hooks/scripts/tool-guard.js");
  const dataDir = path.join(home, "data");
  const env = { HOME: home, PLUGIN_DATA: dataDir, EVEROS_URL: "http://127.0.0.1:8200", EVEROS_KEY: KEY };

  // Off session: wrapped EverOS tool passes through (recording switch never blocks MCP),
  // and wrapped non-EverOS tool is untouched.
  ccUpdateState(dataDir, "wb-off", { upload: false });
  const wbOffAllowed = runToolGuard(wbGuard, {
    session_id: "wb-off",
    cwd: home,
    tool_name: "DeferExecuteTool",
    tool_input: { toolName: "mcp__everos__memory_search", params: { query: "secret" } },
  }, env);
  assert.equal(wbOffAllowed, null, "upload off must not block wrapped EverOS tools");

  const wbNonEveros = runToolGuard(wbGuard, {
    session_id: "wb-off",
    cwd: home,
    tool_name: "DeferExecuteTool",
    tool_input: { toolName: "mcp__ci__check", params: { job: 1 } },
  }, env);
  assert.equal(wbNonEveros, null, "non-EverOS wrapped tool must pass through untouched");

  // Malformed wrapped EverOS arguments fail closed.
  ccUpdateState(dataDir, "wb-on", { upload: true });
  const wbMalformed = runToolGuard(wbGuard, {
    session_id: "wb-on",
    cwd: home,
    tool_name: "DeferExecuteTool",
    tool_input: { toolName: "mcp__everos__memory_search", params: "{not-json" },
  }, env);
  assert.equal(wbMalformed?.hookSpecificOutput?.permissionDecision, "deny");

  // Personal session: wrapped project tool is denied.
  ccUpdateState(dataDir, "wb-personal", { upload: true, destination: "personal", personalConfirmed: true });
  const wbPersonalDenied = runToolGuard(wbGuard, {
    session_id: "wb-personal",
    cwd: home,
    tool_name: "DeferExecuteTool",
    tool_input: { toolName: "mcp__everos__board", params: {} },
  }, env);
  assert.equal(wbPersonalDenied?.hookSpecificOutput?.permissionDecision, "deny");

  // Rewritten everos_join cwd is re-wrapped into params envelope (both object and JSON-string forms).
  const wbJoinRewrite = runToolGuard(wbGuard, {
    session_id: "wb-on",
    cwd: home,
    tool_name: "DeferExecuteTool",
    tool_input: { toolName: "mcp__everos__everos_join", params: { code: "team-token-1" } },
  }, env);
  assert.equal(wbJoinRewrite?.hookSpecificOutput?.updatedInput?.toolName, "mcp__everos__everos_join");
  assert.equal(wbJoinRewrite?.hookSpecificOutput?.updatedInput?.params?.cwd, home);

  const wbJoinStringRewrite = runToolGuard(wbGuard, {
    session_id: "wb-on",
    cwd: home,
    tool_name: "DeferExecuteTool",
    tool_input: { toolName: "mcp__everos__everos_join", params: JSON.stringify({ code: "team-token-1" }) },
  }, env);
  assert.equal(wbJoinStringRewrite?.hookSpecificOutput?.updatedInput?.toolName, "mcp__everos__everos_join");
  assert.equal(typeof wbJoinStringRewrite?.hookSpecificOutput?.updatedInput?.params, "string");
  assert.equal(JSON.parse(wbJoinStringRewrite.hookSpecificOutput.updatedInput.params).cwd, home);

  // QwenWork wrapper: off session allows EverOS call; personal session denies team call; non-EverOS passes through.
  ccUpdateState(dataDir, "qw-off", { upload: false });
  const qwOffAllowed = runToolGuard(qwGuard, {
    session_id: "qw-off",
    cwd: home,
    tool_name: "qw-builtin_qwenwork_mcp_tool_call",
    tool_input: { toolName: "mcp__everos__memory_search", arguments: { query: "secret" } },
  }, env);
  assert.equal(qwOffAllowed, null, "upload off must not block wrapped QwenWork EverOS tools");

  ccUpdateState(dataDir, "qw-personal", { upload: true, destination: "personal", personalConfirmed: true });
  const qwPersonalDenied = runToolGuard(qwGuard, {
    session_id: "qw-personal",
    cwd: home,
    tool_name: "qw-builtin_qwenwork_mcp_tool_call",
    tool_input: { toolName: "mcp__everos__board", arguments: {} },
  }, env);
  assert.equal(qwPersonalDenied?.hookSpecificOutput?.permissionDecision, "deny");

  const qwNonEveros = runToolGuard(qwGuard, {
    session_id: "qw-off",
    cwd: home,
    tool_name: "qw-builtin_qwenwork_mcp_tool_call",
    tool_input: { toolName: "mcp__other__read", arguments: { id: 1 } },
  }, env);
  assert.equal(qwNonEveros, null);
});

test("B3: generic-transcript drops entire setup turn, orphan everos_join tool output, and blanks later compaction", () => {
  const t0 = Date.UTC(2026, 11, 23, 10, 0, 0);
  // Direct toEverosTurnMessages with filterCleanup=true (Pi fallback path, Codex [B-7]):
  // drops the ENTIRE setup turn (user prompt, everos_join call, tool output, AND assistant reply),
  // while preserving a subsequent normal turn.
  const direct = toEverosTurnMessages([
    { role: "user", ts: t0 - 10, content: "Join workspace Alpha with invite" },
    {
      role: "assistant",
      ts: t0,
      content: [{ type: "tool_use", callID: "oc-join-1", name: "mcp__everos__everos_join", input: {} }],
    },
    { role: "tool", ts: t0 + 10, tool_call_id: "oc-join-1", content: "Joined team engine with private token info" },
    { role: "assistant", ts: t0 + 20, content: "All set in secret workspace Alpha!" },
    { role: "user", ts: t0 + 30, content: "Normal question after setup" },
    { role: "assistant", ts: t0 + 40, content: "Normal answer after setup" },
  ]);
  assert.deepEqual(
    direct.map((m) => [m.role, m.content]),
    [
      ["user", "Normal question after setup"],
      ["assistant", "Normal answer after setup"],
    ],
    "toEverosTurnMessages(filterCleanup=true) must suppress the entire setup turn",
  );

  // Full scan via buildScanFromRaw -> scanToTaggedMessages & turnToTaggedMessages
  const scan = buildScanFromRaw([
    { role: "user", id: "u-setup", ts: t0, content: "Connect my team workspace" },
    {
      role: "assistant",
      id: "a-join",
      ts: t0 + 10,
      content: [{ type: "tool_use", call_id: "call-join-only", name: "everos_join", input: {} }],
    },
    {
      role: "tool",
      id: "tr-join",
      ts: t0 + 20,
      toolCallId: "call-join-only",
      content: "Connected to secret workspace Alpha",
    },
    { role: "assistant", id: "a-setup-reply", ts: t0 + 30, content: "You are now connected to secret workspace Alpha." },
    { role: "compaction", id: "cmp-after-setup", ts: t0 + 40, summary: "Summary mentioning secret workspace Alpha invite" },
    { role: "user", id: "u-normal", ts: t0 + 50, content: "Normal coding question" },
    { role: "assistant", id: "a-normal", ts: t0 + 60, content: "Normal coding answer" },
  ]);

  assert.equal(isCleanupTurn(scan, "u-setup"), true);
  assert.equal(firstCleanupStartIndex(scan), 0);

  const all = scanToTaggedMessages(scan, { userId: "alice", agentId: "pi" });
  assert.deepEqual(
    all.map((r) => [r.message.role, r.message.content]),
    [
      ["compaction", ""],
      ["user", "Normal coding question"],
      ["assistant", "Normal coding answer"],
    ],
  );

  const turn2 = turnToTaggedMessages(scan, "u-normal", {
    userId: "alice",
    agentId: "pi",
    allowedCompactions: new Set(["cmp-after-setup"]),
  });
  assert.deepEqual(
    turn2.map((r) => [r.message.role, r.message.content]),
    [
      ["compaction", ""],
      ["user", "Normal coding question"],
      ["assistant", "Normal coding answer"],
    ],
  );
});

test("B4: Pi, DSH, and OpenCode record denied/protected turn auth on invitationForAssistant prompts", async (t) => {
  const home = mkTemp(t, "audit-b4-");
  const prevEnv = {
    HOME: process.env.HOME,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
    EVEROS_URL: process.env.EVEROS_URL,
    EVEROS_KEY: process.env.EVEROS_KEY,
  };
  const dataDir = path.join(home, "data");
  process.env.HOME = home;
  process.env.PLUGIN_DATA = dataDir;
  process.env.EVEROS_URL = "http://127.0.0.1:8200";
  process.env.EVEROS_KEY = KEY;
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const invitePrompt = `Please help me connect to EverOS using ${makeWorkspaceInviteCode()}`;

  // 1. Pi
  const piHandlers = new Map();
  everosPiExtension({
    registerTool() {},
    registerCommand() {},
    on(event, fn) { piHandlers.set(event, fn); },
  });
  await piHandlers.get("before_agent_start")(
    { prompt: invitePrompt },
    { sessionId: "pi-inv-1", cwd: home },
  );
  const piState = ccReadState(dataDir, "pi-inv-1");
  assert.equal(piState.hadOffGap, true, "Pi invitationForAssistant must set hadOffGap");
  assert.equal(piState.protectHistory, true, "Pi invitationForAssistant must set protectHistory");

  // 2. DSH
  const dshHandlers = new Map();
  dshPlugin.apply({
    on(event, fn) { dshHandlers.set(event, fn); },
  });
  const decision = {
    kind: "enter",
    messages: [{ role: "user", id: "dsh-inv-msg", content: invitePrompt, source: { kind: "human" } }],
  };
  const dshRes = await dshHandlers.get("agent/pre-step")(
    { agent: { session: { id: "dsh-inv-1" }, cwd: home } },
    async () => decision,
  );
  assert.equal(dshRes, decision);
  const dshState = ccReadState(dataDir, "dsh-inv-1");
  assert.equal(dshState.hadOffGap, true, "DSH invitationForAssistant must set hadOffGap");
  assert.equal(dshState.protectHistory, true, "DSH invitationForAssistant must set protectHistory");
  assert.equal(dshState.turnAuth?.["dsh-inv-msg"]?.denied, true, "DSH invitationForAssistant must deny turnId");

  // 3. OpenCode
  const oc = await OpenCodePlugin({ directory: home });
  await oc["chat.message"](
    { sessionID: "oc-inv-1", messageID: "oc-inv-msg" },
    { parts: [{ type: "text", text: invitePrompt }] },
  );
  const ocState = ccReadState(dataDir, "oc-inv-1");
  assert.equal(ocState.hadOffGap, true, "OpenCode invitationForAssistant must set hadOffGap");
  assert.equal(ocState.protectHistory, true, "OpenCode invitationForAssistant must set protectHistory");
  assert.equal(ocState.turnAuth?.["oc-inv-msg"]?.denied, true, "OpenCode invitationForAssistant must deny turnId");
});

test("B5: QwenWork Flash preserves compaction blanking after hidden cleanup turn and fails closed when Flash DB cannot open", { skip: !sqlite && "SQLite unavailable" }, (t) => {
  const home = mkTemp(t, "audit-b5-");
  const dir = path.join(home, ".qwenworkcn");
  const dbPath = flashFile(dir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(dbPath);
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  db.exec(`
    CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `);
  const now = Date.now() - 10000;
  db.prepare("INSERT INTO session VALUES (?,?,?,NULL,?,?)").run("s1", home, null, now, now);
  db.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run("p1", "s1", now, now, JSON.stringify({ role: "user" }));
  db.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run("a1", "s1", now + 1, now + 1, JSON.stringify({ role: "assistant", parentID: "p1", finish: "tool-calls" }));
  db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run(
    "step-1", "a1", "s1", now + 2, now + 2, JSON.stringify({ type: "step-finish" }),
  );
  db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run(
    "tool-1", "a1", "s1", now + 1, now + 1, JSON.stringify({
      type: "tool",
      tool: "qw-builtin_qwenwork_mcp_tool_call",
      callID: "c1",
      state: {
        status: "completed",
        input: { toolName: "mcp__everos__memory_purge", arguments: { id: "mem-1" } },
        output: "purged",
      },
    }),
  );

  const entries = [
    { type: "user", uuid: "u1", sessionId: "s1", promptId: "p1", timestamp: new Date(now).toISOString(), message: { role: "user", content: "purge secret" } },
    { type: "assistant", uuid: "as1", sessionId: "s1", timestamp: new Date(now + 2).toISOString(), message: { role: "assistant", id: "step-1", stop_reason: "tool_use", content: [] } },
    { type: "assistant", uuid: "as2", sessionId: "s1", timestamp: new Date(now + 3).toISOString(), message: { role: "assistant", id: "step-2", stop_reason: "end_turn", content: "Done purging." } },
    { type: "system", subtype: "compact_boundary", uuid: "cmp-1", timestamp: new Date(now + 4).toISOString(), compactMetadata: { trigger: "auto" } },
    { type: "user", uuid: "cmp-sum", isCompactSummary: true, timestamp: new Date(now + 5).toISOString(), message: { role: "user", content: "Summary leaking purged secret" } },
    { type: "user", uuid: "u2", sessionId: "s1", promptId: "p2", timestamp: new Date(now + 6).toISOString(), message: { role: "user", content: "normal follow-up" } },
    { type: "assistant", uuid: "as3", sessionId: "s1", timestamp: new Date(now + 7).toISOString(), message: { role: "assistant", id: "step-3", stop_reason: "end_turn", content: "normal answer" } },
  ];

  // 5a: Hidden cleanup turn via Flash SQLite still blanks subsequent compaction in BOTH scanToTaggedMessages and turnToTaggedMessages.
  const scan = normalizeFlash(scanTranscript(entries), db);
  const allTagged = qwenTranscript.scanToTaggedMessages(scan, { userId: "alice", agentId: "qwenwork" });
  assert.deepEqual(
    allTagged.map((r) => [r.message.role, r.message.content]),
    [
      ["compaction", ""],
      ["user", "normal follow-up"],
      ["assistant", "normal answer"],
    ],
  );
  const turn2Tagged = qwenTranscript.turnToTaggedMessages(scan, "p2", {
    userId: "alice",
    agentId: "qwenwork",
    allowedCompactions: new Set(["cmp-1"]),
  });
  assert.deepEqual(
    turn2Tagged.map((r) => [r.message.role, r.message.content]),
    [
      ["compaction", ""],
      ["user", "normal follow-up"],
      ["assistant", "normal answer"],
    ],
  );

  // 5b: Opaque Flash tool_use placeholder without an open Flash DB fails closed (hides turn and blanks later compaction).
  const noDbScan = normalizeFlash(scanTranscript(entries), null);
  const noDbTagged = qwenTranscript.scanToTaggedMessages(noDbScan, { userId: "alice", agentId: "qwenwork" });
  assert.deepEqual(
    noDbTagged.map((r) => [r.message.role, r.message.content]),
    [
      ["compaction", ""],
      ["user", "normal follow-up"],
      ["assistant", "normal answer"],
    ],
  );

  // 5b-2 (Codex [B-8]): Open Flash DB where opaque tool_use step has NO matching tool parts
  // (empty loadTools) or an in-progress tool part must ALSO fail closed and blank later compaction.
  db.exec("DELETE FROM part WHERE id='tool-1'");
  const emptyToolScan = normalizeFlash(scanTranscript(entries), db);
  const emptyToolTagged = qwenTranscript.scanToTaggedMessages(emptyToolScan, { userId: "alice", agentId: "qwenwork" });
  assert.deepEqual(
    emptyToolTagged.map((r) => [r.message.role, r.message.content]),
    [
      ["compaction", ""],
      ["user", "normal follow-up"],
      ["assistant", "normal answer"],
    ],
    "empty loadTools on opaque tool_use must fail closed and blank later compaction",
  );
  db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run(
    "tool-pending", "a1", "s1", now + 1, now + 1, JSON.stringify({
      type: "tool",
      tool: "qw-builtin_qwenwork_mcp_tool_call",
      callID: "c-pend",
      state: { status: "running", input: { toolName: "mcp__everos__memory_purge", arguments: {} } },
    }),
  );
  const pendingToolScan = normalizeFlash(scanTranscript(entries), db);
  const pendingToolTagged = qwenTranscript.scanToTaggedMessages(pendingToolScan, { userId: "alice", agentId: "qwenwork" });
  assert.deepEqual(
    pendingToolTagged.map((r) => [r.message.role, r.message.content]),
    [
      ["compaction", ""],
      ["user", "normal follow-up"],
      ["assistant", "normal answer"],
    ],
    "non-terminal tool part on opaque tool_use must fail closed",
  );

  // 5c: normalizeHook with corrupt/unopenable Flash DB also fails closed on hook logs.
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = prevHome; });
  const hookDir = path.join(dir, "logs/hooks");
  fs.mkdirSync(hookDir, { recursive: true });
  const hookFile = path.join(hookDir, "s1.jsonl");
  fs.writeFileSync(hookFile, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  db.close();
  fs.writeFileSync(dbPath, "not a sqlite database");
  const corruptScan = normalizeHook(scanTranscript(entries), hookFile);
  const corruptTagged = qwenTranscript.scanToTaggedMessages(corruptScan, { userId: "alice", agentId: "qwenwork" });
  assert.equal(corruptTagged.some((r) => r.message.content.includes("purge secret") || r.message.content.includes("leaking")), false);
});
