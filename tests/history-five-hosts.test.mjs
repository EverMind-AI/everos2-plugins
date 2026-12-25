import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { activityMtime, discover, stamp } from "../scripts/history/catalog.mjs";
import { localTasks, preview, resume, start, taskContext } from "../scripts/history/tasks.mjs";
import { localState, readSnapshot, transfer } from "../scripts/history/transfer.mjs";
import { run } from "../scripts/history/worker.mjs";
import { adapters } from "../scripts/history/adapters.mjs";
import { decodeZstdFirstLine, decodeZstdFrames, scanZstdFrames } from "../scripts/history/zstd-frames.mjs";
import { readStateDetail, updateState } from "../claude-code/hooks/scripts/lib/state.js";
import { startFakeEngine, KEY } from "../claude-code/tests/helpers/fake-engine.js";

const hasNode24 = Number(process.versions.node.split(".")[0]) >= 24;
const skipNode24 = !hasNode24 && "SQLite and Zstandard history tests require Node.js 24+";

function mkdtemp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

function setOldMtime(file, agoMs = 60_000) {
  const when = new Date(Date.now() - agoMs);
  fs.utimesSync(file, when, when);
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
}

function writeMultiFrameZstd(file, batches) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const frames = batches.map(rows =>
    zlib.zstdCompressSync(Buffer.from(rows.map(r => JSON.stringify(r)).join("\n") + "\n")),
  );
  fs.writeFileSync(file, Buffer.concat(frames));
}

async function createFakeImportEngine(t, options = {}) {
  const upstream = await startFakeEngine(options);
  const imports = new Map();
  const proxy = http.createServer((req, res) => {
    const [pathname] = req.url.split("?");
    if (pathname === "/api/v3/imports" || pathname.startsWith("/api/v3/imports/")) {
      let raw = "";
      req.on("data", c => { raw += c; });
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : null;
        const reply = (status, data) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify({ request_id: "r", data }));
        };
        if (pathname === "/api/v3/imports" && req.method === "GET") {
          const items = [...imports.values()];
          return reply(200, { items, total: items.length });
        }
        if (pathname === "/api/v3/imports" && req.method === "POST") {
          const id = `batch-${imports.size + 1}`;
          const batch = {
            id,
            request_id: body.request_id,
            workspace_name: body.workspace_name,
            days: body.days,
            generation: 0,
            revision: 0,
            state: "uploading",
            sessions: body.sessions.map(s => ({
              ...s,
              upload_state: "pending",
              extraction_state: "not_applicable",
              messages_confirmed: 0,
            })),
          };
          imports.set(id, batch);
          return reply(201, { ...batch, created: true });
        }
        const id = decodeURIComponent(pathname.slice("/api/v3/imports/".length));
        const batch = imports.get(id);
        if (!batch) {
          res.writeHead(404, { "content-type": "application/json" });
          return res.end(JSON.stringify({ request_id: "r", error: { code: "not_found", message: "missing" } }));
        }
        if (options.rejectImport?.(req.method, body, batch)) return reply(503, null);
        if (req.method === "GET") return reply(200, batch);
        if (req.method === "POST") {
          if (body.action === "claim") {
            batch.generation += 1;
            batch.revision = 0;
          } else {
            batch.revision = body.revision;
          }
          if (body.action === "confirm") {
            const s = batch.sessions.find(x => x.source_key === body.source_key);
            if (s) s.messages_confirmed += body.message_ids.length;
          } else if (body.action === "seal") {
            const s = batch.sessions.find(x => x.source_key === body.source_key);
            if (s) s.upload_state = "uploaded";
          } else if (body.action === "fail") {
            const s = batch.sessions.find(x => x.source_key === body.source_key);
            if (s) { s.upload_state = "failed"; s.error = body.error; }
          }
          return reply(200, {
            ...batch,
            ack: { report_id: body.report_id, generation: batch.generation, revision: batch.revision },
          });
        }
        res.writeHead(405); res.end();
      });
      return;
    }
    const target = new URL(req.url, upstream.url);
    const out = http.request(target, { method: req.method, headers: req.headers }, up => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    req.pipe(out);
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${proxy.address().port}`;
  t.after(async () => {
    await new Promise(resolve => proxy.close(resolve));
    await upstream.close();
  });
  return { url, imports, sessions: upstream.sessions, requests: upstream.requests };
}

// ---------------------------------------------------------------------------
// 1. Multi-frame Zstandard decoder
// ---------------------------------------------------------------------------

test("multi-frame zstd decodes all concatenated frames, preserves split UTF-8, honors RFC 8878 bits and fails closed on torn/oversize frames", { skip: skipNode24 }, () => {
  const f1 = zlib.zstdCompressSync(Buffer.from('{"type":"session"}\n'));
  const f2 = zlib.zstdCompressSync(Buffer.from('{"seq":0}\n'));
  const f3 = zlib.zstdCompressSync(Buffer.from('{"seq":1}\n'));
  const combined = Buffer.concat([f1, f2, f3]);

  // Native one-shot decoding varies across Node releases. Check the exact log we recover.
  const full = decodeZstdFrames(combined);
  assert.equal(full.frames.length, 3);
  assert.equal(full.tornStart, undefined);
  assert.equal(full.text, '{"type":"session"}\n{"seq":0}\n{"seq":1}\n');

  const headOnly = decodeZstdFrames(combined, 1);
  assert.equal(headOnly.frames.length, 1);
  assert.equal(headOnly.text.trim(), '{"type":"session"}');

  // Multi-byte UTF-8 character ("你" = E4 BD A0) and first line split across frame boundaries decode cleanly.
  const utf8Bytes = Buffer.from('{"type":"session","title":"你好"}\n{"seq":0}\n', "utf8");
  const splitAt = utf8Bytes.indexOf(0xe4) + 1;
  const splitCombined = Buffer.concat([
    zlib.zstdCompressSync(utf8Bytes.subarray(0, splitAt)),
    zlib.zstdCompressSync(utf8Bytes.subarray(splitAt)),
  ]);
  assert.equal(decodeZstdFrames(splitCombined).text, '{"type":"session","title":"你好"}\n{"seq":0}\n');
  assert.equal(decodeZstdFirstLine(splitCombined), '{"type":"session","title":"你好"}');

  // RFC 8878 §3.1.1.1.1.3: bit 4 (0x10) is Unused and ignored; bit 3 (0x08) is Reserved and rejected.
  const unusedBitFrame = Buffer.from(f1);
  unusedBitFrame[4] |= 0x10;
  assert.equal(scanZstdFrames(unusedBitFrame).frames.length, 1);
  const reservedBitFrame = Buffer.from(f1);
  reservedBitFrame[4] |= 0x08;
  assert.throws(() => scanZstdFrames(reservedBitFrame), /reserved frame-header bit/i);

  // Truncate trailing frame bytes: scanner reports tornStart, default decode fails closed, allowTorn opts in.
  const torn = Buffer.concat([f1, f2, f3.subarray(0, 6)]);
  assert.throws(() => decodeZstdFrames(torn), /corrupt or truncated/i);
  const recovered = decodeZstdFrames(torn, Number.POSITIVE_INFINITY, { allowTorn: true });
  assert.equal(recovered.frames.length, 2);
  assert.equal(recovered.tornStart, f1.length + f2.length);
  assert.equal(recovered.text.trim().split("\n").length, 2);

  // RFC 8878 §3.1.1.2.4: block size > 128 KiB (131073) fails closed even if followed by another frame.
  const badBlock = Buffer.alloc(4 + 2 + 3);
  badBlock.writeUInt32LE(0xfd2fb528, 0);
  badBlock[4] = 0x20; // single segment, 1-byte FCS
  badBlock[5] = 0x00;
  badBlock.writeUIntLE((131073 << 3) | (0 << 1) | 1, 6, 3);
  assert.throws(() => scanZstdFrames(Buffer.concat([f1, badBlock, f2])), /exceeds 128 KiB/i);

  // Corrupt magic fails closed.
  assert.throws(() => scanZstdFrames(Buffer.from("not-zstd-bytes")), /invalid frame magic/i);
});

// ---------------------------------------------------------------------------
// 2. Pi Coding Agent
// ---------------------------------------------------------------------------

test("Pi discovery and snapshot follow active tree branch, keep tool calls/compactions and block off anywhere", async t => {
  const root = mkdtemp(t, "everos-pi-");
  const ws = path.join(root, "workspace");
  const other = path.join(root, "workspace-other");
  fs.mkdirSync(ws); fs.mkdirSync(other);
  const piRoot = path.join(root, "pi-agent");
  const t0 = Date.now() - 120_000;
  const iso = ms => new Date(ms).toISOString();

  // Main branched session: root -> abandoned branch (e1a) AND active branch (e2 -> e3 -> cmp -> e4 -> e5).
  const mainFile = path.join(piRoot, "sessions", "--workspace--", "2026-12-17_pi-main.jsonl");
  writeJsonl(mainFile, [
    { type: "session", version: 3, id: "pi-main", timestamp: iso(t0), cwd: ws },
    { type: "message", id: "e1", parentId: null, timestamp: iso(t0 + 1000), message: { role: "user", content: "initial question", timestamp: t0 + 1000 } },
    { type: "message", id: "e1a", parentId: "e1", timestamp: iso(t0 + 2000), message: { role: "assistant", content: [{ type: "text", text: "abandoned branch reply" }], timestamp: t0 + 2000 } },
    { type: "message", id: "e2", parentId: "e1", timestamp: iso(t0 + 3000), message: { role: "assistant", content: [{ type: "text", text: "checking" }, { type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.txt" } }], timestamp: t0 + 3000 } },
    { type: "message", id: "e3", parentId: "e2", timestamp: iso(t0 + 4000), message: { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "file body" }], isError: false, timestamp: t0 + 4000 } },
    { type: "compaction", id: "cmp1", parentId: "e3", timestamp: iso(t0 + 5000), summary: "compacted summary", firstKeptEntryId: "e3", tokensBefore: 1200 },
    { type: "session_info", id: "info1", parentId: "cmp1", timestamp: iso(t0 + 5500), name: "Auth refactor" },
    { type: "message", id: "e4", parentId: "info1", timestamp: iso(t0 + 6000), message: { role: "user", content: "follow up", timestamp: t0 + 6000 } },
    { type: "message", id: "e5", parentId: "e4", timestamp: iso(t0 + 7000), message: { role: "assistant", content: [{ type: "text", text: "active leaf answer" }], timestamp: t0 + 7000 } },
  ]);
  setOldMtime(mainFile);

  // Abandoned branch contains /everos off -> must fail closed even though active leaf doesn't include it.
  const offFile = path.join(piRoot, "sessions", "--workspace--", "2026-12-17_pi-off.jsonl");
  writeJsonl(offFile, [
    { type: "session", version: 3, id: "pi-off", timestamp: iso(t0), cwd: ws },
    { type: "message", id: "o1", parentId: null, timestamp: iso(t0 + 1000), message: { role: "user", content: "/everos off", timestamp: t0 + 1000 } },
    { type: "message", id: "o2", parentId: null, timestamp: iso(t0 + 2000), message: { role: "user", content: "later branch", timestamp: t0 + 2000 } },
    { type: "message", id: "o3", parentId: "o2", timestamp: iso(t0 + 3000), message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: t0 + 3000 } },
  ]);
  setOldMtime(offFile);

  // Sibling workspace excluded.
  const sibFile = path.join(piRoot, "sessions", "--workspace-other--", "2026-12-17_pi-sib.jsonl");
  writeJsonl(sibFile, [
    { type: "session", version: 3, id: "pi-sib", timestamp: iso(t0), cwd: other },
    { type: "message", id: "s1", parentId: null, timestamp: iso(t0 + 1000), message: { role: "user", content: "other", timestamp: t0 + 1000 } },
  ]);

  const found = await discover(ws, ["pi"], { recent: true, sourceRoots: { pi: piRoot } });
  assert.deepEqual(found.items.map(i => i.id).sort(), ["pi-main", "pi-off"]);
  const mainItem = found.items.find(i => i.id === "pi-main");
  assert.equal(mainItem.title, "Auth refactor");
  assert.equal(mainItem.time, t0 + 7000);

  const scan = await readSnapshot(mainItem, ws, adapters.pi.transcript);
  const tagged = adapters.pi.transcript.scanToTaggedMessages(scan, { userId: "alice", agentId: "pi" });
  const contents = tagged.map(r => r.message.content);
  assert.ok(contents.includes("active leaf answer"));
  assert.ok(contents.includes("file body"));
  assert.ok(contents.includes("compacted summary"));
  assert.ok(!contents.includes("abandoned branch reply"), "abandoned branch must not be imported");
  assert.equal(tagged.find(r => r.message.role === "assistant" && r.message.tool_calls)?.message.tool_calls[0].function.name, "read");

  const offItem = found.items.find(i => i.id === "pi-off");
  assert.equal(await readSnapshot(offItem, ws, adapters.pi.transcript), null);
});

// ---------------------------------------------------------------------------
// 3. OpenCode (SQLite WAL, subagents, revert, single-DB sibling isolation)
// ---------------------------------------------------------------------------

test("OpenCode isolates sibling active writes in shared opencode.db, honors revert/compaction and blocks /off", { skip: skipNode24 }, async t => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const root = mkdtemp(t, "everos-opencode-");
  const ws = path.join(root, "workspace");
  const other = path.join(root, "other");
  fs.mkdirSync(ws); fs.mkdirSync(other);
  const dbPath = path.join(root, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `);
  const oldTs = Date.now() - 300_000;
  const nowTs = Date.now();
  const insSess = db.prepare("INSERT INTO session VALUES (?,?,?,?,?,?,?,?)");
  const insMsg = db.prepare("INSERT INTO message VALUES (?,?,?,?,?)");
  const insPart = db.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)");

  // Primary session with tool part, compaction summary, and reverted tail.
  insSess.run("ses_main", "p1", null, ws, "Fix search", JSON.stringify({ messageID: "msg_04" }), oldTs, oldTs + 5000);
  insMsg.run("msg_01", "ses_main", oldTs + 1000, oldTs + 1000, JSON.stringify({ role: "user", time: { created: oldTs + 1000 } }));
  insPart.run("prt_01", "msg_01", "ses_main", oldTs + 1000, oldTs + 1000, JSON.stringify({ type: "text", text: "search bug" }));
  insMsg.run("msg_02", "ses_main", oldTs + 2000, oldTs + 2500, JSON.stringify({ role: "assistant", time: { created: oldTs + 2000, completed: oldTs + 2500 } }));
  insPart.run("prt_02", "msg_02", "ses_main", oldTs + 2000, oldTs + 2500, JSON.stringify({
    type: "tool", callID: "call_1", tool: "grep",
    state: { status: "completed", input: { pattern: "foo" }, output: "match.js:1" },
  }));
  insPart.run("prt_03", "msg_02", "ses_main", oldTs + 2400, oldTs + 2500, JSON.stringify({ type: "text", text: "found it" }));
  insMsg.run("msg_03", "ses_main", oldTs + 3000, oldTs + 3000, JSON.stringify({ role: "assistant", summary: true, finish: "stop", time: { created: oldTs + 3000 } }));
  insPart.run("prt_04", "msg_03", "ses_main", oldTs + 3000, oldTs + 3000, JSON.stringify({ type: "text", text: "compact note" }));
  // Reverted message must be omitted from upload.
  insMsg.run("msg_04", "ses_main", oldTs + 4000, oldTs + 4000, JSON.stringify({ role: "user", time: { created: oldTs + 4000 } }));
  insPart.run("prt_05", "msg_04", "ses_main", oldTs + 4000, oldTs + 4000, JSON.stringify({ type: "text", text: "reverted prompt" }));

  // Subagent child session -> must be excluded.
  insSess.run("ses_sub", "p1", "ses_main", ws, "Sub", null, oldTs, oldTs + 2000);
  insMsg.run("msg_s1", "ses_sub", oldTs + 1000, oldTs + 1000, JSON.stringify({ role: "user", time: { created: oldTs + 1000 } }));
  insPart.run("prt_s1", "msg_s1", "ses_sub", oldTs + 1000, oldTs + 1000, JSON.stringify({ type: "text", text: "subagent" }));

  // Empty stub session -> skipped.
  insSess.run("ses_empty", "p1", null, ws, "Empty", null, oldTs, oldTs);

  // Reverted /everos:off session -> must still be blocked fail-closed.
  insSess.run("ses_off", "p1", null, ws, "Off", JSON.stringify({ messageID: "msg_o2" }), oldTs, oldTs + 2000);
  insMsg.run("msg_o1", "ses_off", oldTs + 1000, oldTs + 1000, JSON.stringify({ role: "user", time: { created: oldTs + 1000 } }));
  insPart.run("prt_o1", "msg_o1", "ses_off", oldTs + 1000, oldTs + 1000, JSON.stringify({ type: "text", text: "hi" }));
  insMsg.run("msg_o2", "ses_off", oldTs + 1500, oldTs + 1500, JSON.stringify({ role: "user", time: { created: oldTs + 1500 } }));
  insPart.run("prt_o2", "msg_o2", "ses_off", oldTs + 1500, oldTs + 1500, JSON.stringify({ type: "text", text: "/everos:off" }));

  // Active sibling session writing right now in the same opencode.db.
  insSess.run("ses_live", "p1", null, other, "Live", null, nowTs, nowTs);
  insMsg.run("msg_l1", "ses_live", nowTs, nowTs, JSON.stringify({ role: "user", time: { created: nowTs } }));
  insPart.run("prt_l1", "msg_l1", "ses_live", nowTs, nowTs, JSON.stringify({ type: "text", text: "live now" }));

  const found = await discover(ws, ["opencode"], { recent: true, sourceRoots: { opencode: dbPath } });
  assert.deepEqual(found.items.map(i => i.id).sort(), ["ses_main", "ses_off"]);
  const mainItem = found.items.find(i => i.id === "ses_main");
  assert.ok(Date.now() - activityMtime(mainItem) >= 10_000, "old session stays quiet despite live sibling in same DB");

  // Sibling write in opencode.db must NOT invalidate ses_main's stamp!
  insMsg.run("msg_l2", "ses_live", nowTs + 10, nowTs + 10, JSON.stringify({ role: "assistant", time: { created: nowTs + 10 } }));
  assert.equal(stamp(mainItem), mainItem.stamp);

  const scan = await readSnapshot(mainItem, ws, adapters.opencode.transcript);
  const tagged = adapters.opencode.transcript.scanToTaggedMessages(scan, { userId: "alice", agentId: "opencode" });
  const contents = tagged.map(r => r.message.content);
  assert.ok(contents.includes("search bug"));
  assert.ok(contents.includes("found it"));
  assert.ok(contents.includes("match.js:1"));
  assert.ok(contents.includes("compact note"));
  assert.ok(!contents.includes("reverted prompt"));

  // Reverted /everos:off still returns null.
  assert.equal(await readSnapshot(found.items.find(i => i.id === "ses_off"), ws, adapters.opencode.transcript), null);

  // Corrupt message.data (invalid JSON OR empty `{}` missing role) fails closed so malformed rows never hide /off.
  insSess.run("ses_corrupt", "p1", null, ws, "Corrupt", null, oldTs, oldTs + 2000);
  insMsg.run("msg_c1", "ses_corrupt", oldTs + 1000, oldTs + 1000, "{bad-json");
  insPart.run("prt_c1", "msg_c1", "ses_corrupt", oldTs + 1000, oldTs + 1000, JSON.stringify({ type: "text", text: "/everos:off" }));
  insMsg.run("msg_c2", "ses_corrupt", oldTs + 1500, oldTs + 1500, JSON.stringify({ role: "user", time: { created: oldTs + 1500 } }));
  insPart.run("prt_c2", "msg_c2", "ses_corrupt", oldTs + 1500, oldTs + 1500, JSON.stringify({ type: "text", text: "secret" }));
  insSess.run("ses_empty_role", "p1", null, ws, "EmptyRole", null, oldTs, oldTs + 2000);
  insMsg.run("msg_e1", "ses_empty_role", oldTs + 1000, oldTs + 1000, "{}");
  insPart.run("prt_e1", "msg_e1", "ses_empty_role", oldTs + 1000, oldTs + 1000, JSON.stringify({ type: "text", text: "/everos:off" }));
  insMsg.run("msg_e2", "ses_empty_role", oldTs + 1500, oldTs + 1500, JSON.stringify({ role: "user", time: { created: oldTs + 1500 } }));
  insPart.run("prt_e2", "msg_e2", "ses_empty_role", oldTs + 1500, oldTs + 1500, JSON.stringify({ type: "text", text: "secret after empty role" }));
  const foundCorrupt = await discover(ws, ["opencode"], { recent: true, sourceRoots: { opencode: dbPath } });
  const corruptItem = foundCorrupt.items.find(i => i.id === "ses_corrupt");
  await assert.rejects(() => readSnapshot(corruptItem, ws, adapters.opencode.transcript), /Malformed OpenCode message data/i);
  const emptyRoleItem = foundCorrupt.items.find(i => i.id === "ses_empty_role");
  await assert.rejects(() => readSnapshot(emptyRoleItem, ws, adapters.opencode.transcript), /Malformed OpenCode message data/i);

  // Mutating ses_main itself DOES invalidate its stamp.
  insMsg.run("msg_05", "ses_main", nowTs + 20, nowTs + 20, JSON.stringify({ role: "user", time: { created: nowTs + 20 } }));
  assert.notEqual(stamp(mainItem), mainItem.stamp);
  await assert.rejects(() => readSnapshot(mainItem, ws, adapters.opencode.transcript), /changed after preview/);
  db.close();
});

// ---------------------------------------------------------------------------
// 4. DeepSeek Harness (multi-frame Zstd, subagent filter, synthetic filter)
// ---------------------------------------------------------------------------

test("DSH decodes multi-frame session.v4.jsonl.zstd, excludes subagents/synthetic user rows and blocks /everos-off", { skip: skipNode24 }, async t => {
  const root = mkdtemp(t, "everos-dsh-");
  const ws = path.join(root, "workspace");
  fs.mkdirSync(ws);
  const dshRoot = path.join(root, "dsh-home");
  const t0 = Date.now() - 180_000;

  const mainFile = path.join(dshRoot, "sessions", "--workspace--", "session-dsh1", "session.v4.jsonl.zstd");
  writeMultiFrameZstd(mainFile, [
    [{ type: "session", version: 4, id: "session-dsh1", createdAt: t0, cwd: ws, isSeeded: false, delegationDepth: 0 }],
    [
      { type: "user/message", seq: 0, time: t0 + 1000, data: { role: "user", id: "syn-1", source: { kind: "agent-instructions" }, content: [{ type: "text", text: "synthetic prompt" }] } },
      { type: "user/message", seq: 1, time: t0 + 2000, data: { role: "user", id: "u-1", source: { kind: "user" }, content: [{ type: "text", text: "real question" }] } },
      { type: "session/title", seq: 2, time: t0 + 2500, data: { title: "DSH Review" } },
    ],
    [
      { type: "assistant/message", seq: 3, time: t0 + 3000, data: { message: { id: "a-1", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "grep", arguments: { q: "x" } }, { type: "text", text: "running grep" }] } } },
      { type: "tool/result", seq: 4, time: t0 + 4000, data: { message: { id: "tr-1", role: "tool", toolCallId: "c1", content: [{ type: "text", text: "grep output" }] } } },
      { type: "compaction/summary", seq: 5, time: t0 + 5000, data: { compactionId: "dsh-cmp-1", summary: "trimmed" } },
    ],
  ]);
  setOldMtime(mainFile);

  // Subagent session -> excluded.
  const subFile = path.join(dshRoot, "sessions", "--workspace--", "sub-uuid-1", "session.v4.jsonl.zstd");
  writeMultiFrameZstd(subFile, [
    [{ type: "session", version: 4, id: "sub-uuid-1", createdAt: t0, cwd: ws, parentSession: "session-dsh1", origin: "subagent", delegationDepth: 1 }],
    [{ type: "user/message", seq: 0, time: t0 + 1000, data: { role: "user", id: "su-1", source: { kind: "user" }, content: [{ type: "text", text: "subagent task" }] } }],
  ]);

  // Session with /everos-off -> blocked.
  const offFile = path.join(dshRoot, "sessions", "--workspace--", "session-dsh-off", "session.v4.jsonl.zstd");
  writeMultiFrameZstd(offFile, [
    [{ type: "session", version: 4, id: "session-dsh-off", createdAt: t0, cwd: ws, delegationDepth: 0 }],
    [{ type: "user/message", seq: 0, time: t0 + 1000, data: { role: "user", id: "u-off", source: { kind: "user" }, content: [{ type: "text", text: "/everos-off" }] } }],
  ]);

  const found = await discover(ws, ["dsh"], { recent: true, sourceRoots: { dsh: dshRoot } });
  assert.deepEqual(found.items.map(i => i.id).sort(), ["session-dsh-off", "session-dsh1"]);
  const mainItem = found.items.find(i => i.id === "session-dsh1");
  assert.equal(mainItem.title, "DSH Review");
  assert.equal(mainItem.time, t0 + 3000);

  const scan = await readSnapshot(mainItem, ws, adapters.dsh.transcript);
  const tagged = adapters.dsh.transcript.scanToTaggedMessages(scan, { userId: "alice", agentId: "dsh" });
  const contents = tagged.map(r => r.message.content);
  assert.ok(contents.includes("real question"));
  assert.ok(contents.includes("running grep"));
  assert.ok(contents.includes("grep output"));
  assert.ok(contents.includes("trimmed"));
  assert.ok(!contents.includes("synthetic prompt"));

  assert.equal(await readSnapshot(found.items.find(i => i.id === "session-dsh-off"), ws, adapters.dsh.transcript), null);
});

// ---------------------------------------------------------------------------
// 5. Hermes Agent (compression lineage, rewind, privacy state bridge, profiles)
// ---------------------------------------------------------------------------

test("Hermes stitches compression lineage, dedupes message_uid, excludes subagents/rewind and enforces hermes-session-state", { skip: skipNode24 }, async t => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const root = mkdtemp(t, "everos-hermes-");
  const ws = path.join(root, "workspace");
  fs.mkdirSync(ws);
  const hermesRoot = path.join(root, "hermes-home");
  fs.mkdirSync(path.join(hermesRoot, "profiles", "work"), { recursive: true });
  const dbPath = path.join(hermesRoot, "profiles", "work", "state.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT, session_key TEXT, model_config TEXT,
      parent_session_id TEXT, started_at REAL, ended_at REAL, end_reason TEXT,
      cwd TEXT, title TEXT, last_activity_at REAL, hidden INTEGER DEFAULT 0,
      rewind_count INTEGER DEFAULT 0, transcript_revision INTEGER DEFAULT 0
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT,
      tool_call_id TEXT, tool_calls TEXT, timestamp REAL, _compressed_summary INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0, display_order INTEGER, message_uid TEXT
    );
  `);
  const oldS = Math.floor(Date.now() / 1000) - 300;
  const insS = db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const insM = db.prepare("INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, timestamp, _compressed_summary, active, compacted, display_order, message_uid) VALUES (?,?,?,?,?,?,?,?,?,?,?)");

  // Compression chain: seg1 (end_reason='compression') -> seg2 (cwd inherited from seg1).
  // Each segment maps to its own engine session matching live Hermes 1:1 while inheriting privacy & deduping cloned tails.
  insS.run("h-seg1", "cli", null, "{}", null, oldS, oldS + 10, "compression", ws, "Hermes task", oldS + 10, 0, 0, 1);
  insS.run("h-seg2", "cli", null, "{}", "h-seg1", oldS + 11, null, null, null, "Hermes task", oldS + 20, 0, 1, 2);
  insM.run("h-seg1", "user", "<memory-context>injected</memory-context>\nfirst ask", null, null, oldS + 1, 0, 0, 1, 1, "uid-1");
  insM.run("h-seg1", "assistant", "first reply", null, JSON.stringify([{ id: "hc1", type: "function", function: { name: "bash", arguments: "{\"cmd\":\"ls\"}" } }]), oldS + 2, 0, 0, 1, 2, "uid-2");
  insM.run("h-seg1", "tool", "dir list", "hc1", null, oldS + 3, 0, 0, 1, 3, "uid-3");
  // Plain text starting with "[" must stay verbatim (never parsed as JSON content blocks).
  insM.run("h-seg1", "user", '["private note"]', null, null, oldS + 4, 0, 0, 1, 4, "uid-4");
  // Cloned uid-rewound-cloned exists in seg1 (compacted=1) and was rewound in seg2 (active=0, compacted=0) -> suppressed in BOTH!
  insM.run("h-seg1", "user", "rewound cloned secret", null, null, oldS + 5, 0, 0, 1, 5, "uid-rewound-cloned");
  insM.run("h-seg2", "assistant", "compressed overview", null, null, oldS + 11, 1, 1, 0, 1, "uid-cmp");
  insM.run("h-seg2", "user", '["private note"]', null, null, oldS + 12, 0, 1, 0, 2, "uid-4");
  insM.run("h-seg2", "user", "rewound cloned secret", null, null, oldS + 13, 0, 0, 0, 3, "uid-rewound-cloned");
  insM.run("h-seg2", "user", "second ask", null, null, oldS + 14, 0, 1, 0, 4, "uid-5");
  insM.run("h-seg2", "assistant", "second reply", null, null, oldS + 15, 0, 1, 0, 5, "uid-6");
  // Rewound row (active=0, compacted=0) -> excluded from upload.
  insM.run("h-seg2", "user", "rewound text", null, null, oldS + 16, 0, 0, 0, 6, "uid-rewound");

  // Branch child from seg1 -> independent session, NOT merged into seg2.
  insS.run("h-branch", "cli", null, JSON.stringify({ _branched_from: "h-seg1" }), "h-seg1", oldS + 12, null, null, ws, "Branch", oldS + 14, 0, 0, 0);
  insM.run("h-branch", "user", "branched question", null, null, oldS + 13, 0, 1, 0, 1, "uid-b1");

  // Delegated subagent -> excluded.
  insS.run("h-sub", "cli", null, JSON.stringify({ _delegate_from: "h-seg2", _subagent_id: "w1" }), "h-seg2", oldS + 13, null, null, ws, "Worker", oldS + 14, 0, 0, 0);
  insM.run("h-sub", "user", "worker prompt", null, null, oldS + 13, 0, 1, 0, 1, "uid-sub1");

  // Gateway session with null cwd -> excluded.
  insS.run("h-gw", "telegram", null, "{}", null, oldS, null, null, null, "TG", oldS + 5, 0, 0, 0);
  insM.run("h-gw", "user", "tg msg", null, null, oldS + 1, 0, 1, 0, 1, "uid-gw1");

  // Session with rewound /everos:off -> still blocked fail-closed!
  insS.run("h-off", "cli", null, "{}", null, oldS, null, null, ws, "Off", oldS + 5, 0, 1, 1);
  insM.run("h-off", "user", "hello", null, null, oldS + 1, 0, 1, 0, 1, "uid-o1");
  insM.run("h-off", "user", "/everos:off", null, null, oldS + 2, 0, 0, 0, 2, "uid-o2");

  // Session with upstream Hermes "\x00json:" structured /everos:off -> must be read via BLOB and blocked fail-closed!
  insS.run("h-nul-off", "cli", null, "{}", null, oldS, null, null, ws, "NulOff", oldS + 5, 0, 0, 0);
  insM.run("h-nul-off", "user", '\x00json:[{"type":"text","text":"/everos:off"}]', null, null, oldS + 1, 0, 1, 0, 1, "uid-n1");
  insM.run("h-nul-off", "user", "private after structured off", null, null, oldS + 2, 0, 1, 0, 2, "uid-n2");

  // Cross-workspace compression lineage (parent in otherWs, child in ws) -> must NOT leak parent into ws!
  const otherWs = path.join(root, "other-ws");
  fs.mkdirSync(otherWs);
  insS.run("h-xws-1", "cli", null, "{}", null, oldS, oldS + 5, "compression", otherWs, "XWS", oldS + 5, 0, 0, 1);
  insS.run("h-xws-2", "cli", null, "{}", "h-xws-1", oldS + 6, null, null, ws, "XWS", oldS + 10, 0, 0, 2);
  insM.run("h-xws-1", "user", "foreign workspace secret", null, null, oldS + 1, 0, 0, 1, 1, "uid-x1");
  insM.run("h-xws-2", "user", "current workspace turn", null, null, oldS + 7, 0, 1, 0, 1, "uid-x2");

  const found = await discover(ws, ["hermes"], { recent: true, sourceRoots: { hermes: hermesRoot } });
  assert.deepEqual(found.items.map(i => i.id).sort(), ["h-branch", "h-nul-off", "h-off", "h-seg1", "h-seg2"]);
  const seg1Item = found.items.find(i => i.id === "h-seg1");
  const tipItem = found.items.find(i => i.id === "h-seg2");
  assert.deepEqual(seg1Item.lineage, ["h-seg1"]);
  assert.deepEqual(tipItem.lineage, ["h-seg1", "h-seg2"]);

  // Direct snapshot read of cross-workspace lineage also rejects fail-closed.
  await assert.rejects(
    () => readSnapshot({ id: "h-xws-2", host: "hermes", file: dbPath, stamp: stamp({ id: "h-xws-2", host: "hermes", file: dbPath }) }, ws, adapters.hermes.transcript),
    /different workspace/i,
  );

  // seg1 carries seg1's own turns, preserves plain-text '["private note"]', suppresses descendant-rewound uid,
  // and computes exact Python message_ids using seg1's own engine_session_id (plus aliases when present).
  const seg1Scan = await readSnapshot(seg1Item, ws, adapters.hermes.transcript);
  const seg1Tagged = adapters.hermes.transcript.scanToTaggedMessages(seg1Scan, {
    userId: "alice",
    agentId: "hermes",
    engineSessionId: "h-seg2",
    hermesAliases: { u_bb4e8b73c206b8bf87fdfff9d6168ab4: "legacy-u-1" },
  });
  const seg1Contents = seg1Tagged.map(r => r.message.content);
  assert.ok(seg1Contents.includes("first ask"));
  assert.ok(!seg1Contents.some(c => c.includes("<memory-context>")));
  assert.ok(seg1Contents.includes("dir list"));
  assert.ok(seg1Contents.includes('["private note"]'), "plain text starting with [ must remain verbatim");
  assert.ok(!seg1Contents.includes("rewound cloned secret"), "descendant rewind must suppress parent compacted copy");
  assert.equal(seg1Tagged.find(r => r.message.content === "first ask")?.message.message_id, "legacy-u-1");
  assert.equal(seg1Tagged.find(r => r.message.content === "first reply")?.message.message_id, "a_ff7daebcba599a212d0220c8d2a22586");
  assert.equal(seg1Tagged.find(r => r.message.content === "dir list")?.message.message_id, "t_5a55232d55322fde06cc7df23dcfcc63");
  // Without alias, exact Python message_id is returned directly.
  const seg1NoAlias = adapters.hermes.transcript.scanToTaggedMessages(seg1Scan, { userId: "alice", agentId: "hermes", engineSessionId: "h-seg2" });
  assert.equal(seg1NoAlias.find(r => r.message.content === "first ask")?.message.message_id, "u_bb4e8b73c206b8bf87fdfff9d6168ab4");

  // seg2 carries ONLY seg2's own new turns + compaction summary (cloned ancestor uid-4 and rewound rows excluded).
  const scan = await readSnapshot(tipItem, ws, adapters.hermes.transcript);
  const tagged = adapters.hermes.transcript.scanToTaggedMessages(scan, { userId: "alice", agentId: "hermes", engineSessionId: "h-seg2" });
  const contents = tagged.map(r => r.message.content);
  assert.ok(contents.includes("compressed overview"));
  assert.ok(contents.includes("second ask"));
  assert.ok(contents.includes("second reply"));
  assert.ok(!contents.includes('["private note"]'), "cloned ancestor uid must not duplicate into child segment");
  assert.ok(!contents.includes("rewound text"));
  assert.ok(!contents.includes("rewound cloned secret"));

  assert.equal(await readSnapshot(found.items.find(i => i.id === "h-off"), ws, adapters.hermes.transcript), null);
  assert.equal(await readSnapshot(found.items.find(i => i.id === "h-nul-off"), ws, adapters.hermes.transcript), null);

  // Hermes Python plugin privacy control bridge (hermes-session-state/<sha256>.json).
  const cfgPath = path.join(root, "client.json");
  fs.writeFileSync(cfgPath, "{}");
  const prevCfgEnv = process.env.EVEROS_AUTH__CLIENT_CONFIG;
  process.env.EVEROS_AUTH__CLIENT_CONFIG = cfgPath;
  t.after(() => {
    if (prevCfgEnv === undefined) delete process.env.EVEROS_AUTH__CLIENT_CONFIG;
    else process.env.EVEROS_AUTH__CLIENT_CONFIG = prevCfgEnv;
  });
  const stateDir = path.join(root, "hermes-session-state");
  fs.mkdirSync(stateDir, { recursive: true });
  const seg1Hash = createHash("sha256").update("h-seg1").digest("hex");
  const seg1File = path.join(stateDir, `${seg1Hash}.json`);
  const fakeCfg = { url: "http://127.0.0.1:1", key: KEY, dataDir: path.join(root, "plugin-data") };
  const conn = createHash("sha256").update(JSON.stringify([fakeCfg.url, fakeCfg.key])).digest("hex");

  // Ancestor upload=false blocks the entire compression tip!
  fs.writeFileSync(seg1File, JSON.stringify({
    version: 1, upload: false, privacy_gen: 1, destination: "auto", connection: conn, engine_id: "h-seg1", sent: {}, pending: {},
  }));
  assert.equal(localState(tipItem, fakeCfg, { allowProject: true }).blocked, "upload off or private interval");

  // Ancestor resumed after /everos:off (resume_at set) still blocks wholesale backfill!
  fs.writeFileSync(seg1File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 2, destination: "auto", resume_at: Date.now(), connection: conn, engine_id: "h-seg1", sent: {}, pending: {},
  }));
  assert.equal(localState(tipItem, fakeCfg, { allowProject: true }).blocked, "upload off or private interval");

  // A personal lock never grants permission to send the old conversation to a different identity.
  fs.writeFileSync(seg1File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 0, destination: "personal", connection: "other-conn-hash", engine_id: "other-eng", sent: {}, pending: {},
  }));
  assert.match(localState(tipItem, fakeCfg, { allowProject: true }).blocked, /another connection/);
  const same = { version: 1, upload: true, privacy_gen: 1, destination: "personal",
    connection: conn, engine_id: "original", sent: {}, pending: {} };
  fs.writeFileSync(seg1File, JSON.stringify({ ...same, connection_since: Date.now() }));
  assert.match(localState(tipItem, fakeCfg, { allowProject: true }).blocked, /spans connections/);
  fs.writeFileSync(seg1File, JSON.stringify(same));
  const personalLocked = localState(tipItem, fakeCfg, { allowProject: true });
  assert.equal(personalLocked.blocked, undefined);
  assert.equal(personalLocked.state.destination, "personal");
  assert.equal(personalLocked.state.engineSessionId, undefined);

  // Corrupt state (malformed JSON or invalid sent/pending/aliases) fails closed matching controls.py:69-84.
  fs.writeFileSync(seg1File, "{corrupt");
  assert.equal(localState(tipItem, fakeCfg, { allowProject: true }).blocked, "unreadable privacy state");
  fs.writeFileSync(seg1File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 0, destination: "auto", connection: conn, engine_id: "h-seg1", sent: null, pending: {},
  }));
  assert.equal(localState(tipItem, fakeCfg, { allowProject: true }).blocked, "unreadable privacy state");
  fs.writeFileSync(seg1File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 0, destination: "auto", connection: conn, engine_id: "h-seg1", sent: {}, pending: {}, aliases: "bad",
  }));
  assert.equal(localState(tipItem, fakeCfg, { allowProject: true }).blocked, "unreadable privacy state");

  // Parent personal lock + child project binding must fail closed (never send parent personal content to project).
  const seg2Hash = createHash("sha256").update("h-seg2").digest("hex");
  const seg2File = path.join(stateDir, `${seg2Hash}.json`);
  fs.writeFileSync(seg1File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 0, destination: "personal", connection: conn, engine_id: "eng-h1", sent: {}, pending: {},
  }));
  fs.writeFileSync(seg2File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 0, destination: "project", project_id: "proj-1", connection: conn, engine_id: "eng-h2", sent: {}, pending: {},
  }));
  assert.equal(localState(tipItem, fakeCfg, { allowProject: true }).blocked, "conflicting session destination");
  fs.unlinkSync(seg2File);

  // Child personal lock propagates back to parent segment (never send parent to project when child is personal),
  // AND native `/everos:sync` (`history_reconciled: true`) on child blocks replaying parent under parent ID.
  fs.unlinkSync(seg1File);
  fs.writeFileSync(seg2File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 1, destination: "personal", connection: conn, engine_id: "h-seg2", sent: {}, pending: {},
  }));
  const parentLockedByChild = localState(seg1Item, fakeCfg, { allowProject: true });
  assert.equal(parentLockedByChild.blocked, undefined);
  assert.equal(parentLockedByChild.state.destination, "personal", "child personal lock must propagate to parent segment");
  fs.writeFileSync(seg2File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 1, destination: "personal", history_reconciled: true, connection: conn, engine_id: "h-seg2", sent: {}, pending: {},
  }));
  assert.equal(localState(seg1Item, fakeCfg, { allowProject: true }).blocked, "already synced under a newer compression segment");
  fs.unlinkSync(seg2File);

  // Parent JS personal state + child project binding must ALSO fail closed (B3 across JS & Python state).
  const prevSyncDir = process.env.EVEROS_SYNC_STATE_DIR;
  const jsStateRoot = path.join(root, "js-sync-states");
  process.env.EVEROS_SYNC_STATE_DIR = jsStateRoot;
  t.after(() => {
    if (prevSyncDir === undefined) delete process.env.EVEROS_SYNC_STATE_DIR;
    else process.env.EVEROS_SYNC_STATE_DIR = prevSyncDir;
  });
  updateState(path.join(jsStateRoot, "hermes"), "h-seg1", { upload: true, destination: "personal", personalConfirmed: true });
  fs.writeFileSync(seg2File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 0, destination: "project", project_id: "proj-1", connection: conn, engine_id: "eng-h2", sent: {}, pending: {},
  }));
  assert.equal(localState(tipItem, fakeCfg, { allowProject: true }).blocked, "conflicting session destination");
  fs.rmSync(jsStateRoot, { recursive: true, force: true });
  if (prevSyncDir === undefined) delete process.env.EVEROS_SYNC_STATE_DIR;
  else process.env.EVEROS_SYNC_STATE_DIR = prevSyncDir;
  fs.unlinkSync(seg2File);

  // Valid upload=true + project binding is respected, and ancestor engine_id is NOT inherited by tip segment.
  fs.writeFileSync(seg1File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 0, destination: "project", project_id: "proj-1", connection: conn, engine_id: "eng-h1", sent: {}, pending: {},
  }));
  assert.equal(localState(tipItem, fakeCfg, { allowProject: false }).blocked, "project session");
  const allowed = localState(tipItem, fakeCfg, { allowProject: true });
  assert.equal(allowed.blocked, undefined);
  assert.equal(allowed.state.destination, "project");
  assert.equal(allowed.state.engineSessionId, undefined, "ancestor engine_id must not be inherited");
  // Tip segment's own control file DOES supply engineSessionId and aliases.
  fs.writeFileSync(seg2File, JSON.stringify({
    version: 1, upload: true, privacy_gen: 0, destination: "project", project_id: "proj-1", connection: conn, engine_id: "eng-h2", sent: {}, pending: {}, aliases: { m_new: "m_old" },
  }));
  const withTip = localState(tipItem, fakeCfg, { allowProject: true });
  assert.equal(withTip.state.engineSessionId, "eng-h2");
  assert.deepEqual(withTip.hermesAliases, { m_new: "m_old" });
  fs.unlinkSync(seg1File);
  fs.unlinkSync(seg2File);

  // Offline `everos sync` transfer() works end-to-end for Hermes with agent.name === "hermes".
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const transferCfg = { url: engine.url, key: KEY, subject: "alice", dataDir: path.join(root, "hermes-data"), memory: "agent_memory" };
  const prevData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = transferCfg.dataDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevData;
  });
  const transferred = await transfer(tipItem, ws, transferCfg);
  assert.equal(transferred.sent, 3, JSON.stringify(transferred));
  const stored = engine.sessions.get("h-seg2");
  assert.equal(stored.agent, "hermes");
  assert.ok(stored.closed_at);
  assert.ok(stored.turns.some(m => m.sender_id === "hermes" && m.content === "second reply"));

  // Rotating a newer compression child invalidates tipItem's stamp AND controlStamp (and blocks if child is off).
  const beforeCtrlStamp = localState(tipItem, fakeCfg, { allowProject: true }).hermesControlStamp;
  insS.run("h-seg3", "cli", null, "{}", "h-seg2", oldS + 30, null, null, ws, "Hermes task", oldS + 31, 0, 0, 0);
  db.prepare("UPDATE sessions SET end_reason = 'compression' WHERE id = 'h-seg2'").run();
  assert.notEqual(stamp(tipItem), tipItem.stamp);
  assert.notEqual(localState(tipItem, fakeCfg, { allowProject: true }).hermesControlStamp, beforeCtrlStamp);
  const seg3File = path.join(stateDir, `${createHash("sha256").update("h-seg3").digest("hex")}.json`);
  fs.writeFileSync(seg3File, JSON.stringify({
    version: 1, upload: false, privacy_gen: 1, destination: "auto", connection: conn, engine_id: "h-seg3", sent: {}, pending: {},
  }));
  assert.equal(localState(tipItem, fakeCfg, { allowProject: true }).blocked, "upload off or private interval");
  db.close();
});

// ---------------------------------------------------------------------------
// 6. Cursor CLI minimal (meta.json + agent-transcripts JSONL)
// ---------------------------------------------------------------------------

test("Cursor CLI pairs chats meta.json with agent-transcripts JSONL, skips IDE-only unmatched logs and emits boundary warning", async t => {
  const root = mkdtemp(t, "everos-cursor-");
  const ws = path.join(root, "workspace");
  fs.mkdirSync(ws);
  const cursorRoot = path.join(root, "cursor-home");
  const oldMs = Date.now() - 120_000;
  const hashDir = createHash("md5").update(ws).digest("hex");

  // Matched CLI session.
  const uuid = "80014a8e-b73e-4919-83c9-9a17f68cd219";
  const metaFile = path.join(cursorRoot, "chats", hashDir, uuid, "meta.json");
  fs.mkdirSync(path.dirname(metaFile), { recursive: true });
  fs.writeFileSync(metaFile, JSON.stringify({ schemaVersion: 1, createdAtMs: oldMs - 5000, updatedAtMs: oldMs, hasConversation: true, cwd: ws }));
  const trFile = path.join(cursorRoot, "projects", "truncated-slug-abc", "agent-transcripts", uuid, `${uuid}.jsonl`);
  writeJsonl(trFile, [
    { role: "user", message: { content: [{ type: "text", text: "<user_query>\nfix login\n</user_query>" }] } },
    { role: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "read_file", input: { path: "a.ts" } }, { type: "text", text: "done" }] } },
    { type: "turn_ended", status: "success" },
  ]);
  setOldMtime(metaFile); setOldMtime(trFile);

  // Empty error-only chat (hasConversation: false) -> skipped.
  const errUuid = "43843a91-92ec-42db-8e15-997686fc12e2";
  const errMeta = path.join(cursorRoot, "chats", hashDir, errUuid, "meta.json");
  fs.mkdirSync(path.dirname(errMeta), { recursive: true });
  fs.writeFileSync(errMeta, JSON.stringify({ schemaVersion: 1, createdAtMs: oldMs, updatedAtMs: oldMs, hasConversation: false, cwd: ws }));
  writeJsonl(path.join(cursorRoot, "projects", "truncated-slug-abc", "agent-transcripts", errUuid, `${errUuid}.jsonl`), [
    { type: "turn_ended", status: "error", error: "boom" },
  ]);

  // Unmatched IDE-only transcript without meta.json -> never guesses cwd from slug/text.
  const ideUuid = "99999999-9999-4999-8999-999999999999";
  writeJsonl(path.join(cursorRoot, "projects", "truncated-slug-abc", "agent-transcripts", ideUuid, `${ideUuid}.jsonl`), [
    { role: "user", message: { content: [{ type: "text", text: ws }] } },
  ]);

  // CLI session containing /everos:off -> blocked.
  const offUuid = "11111111-1111-4111-8111-111111111111";
  const offMeta = path.join(cursorRoot, "chats", hashDir, offUuid, "meta.json");
  fs.mkdirSync(path.dirname(offMeta), { recursive: true });
  fs.writeFileSync(offMeta, JSON.stringify({ schemaVersion: 1, createdAtMs: oldMs, updatedAtMs: oldMs, hasConversation: true, cwd: ws }));
  writeJsonl(path.join(cursorRoot, "projects", "truncated-slug-abc", "agent-transcripts", offUuid, `${offUuid}.jsonl`), [
    { role: "user", message: { content: [{ type: "text", text: "<user_query>/everos:off</user_query>" }] } },
  ]);

  // CLI session containing /everos:off in message.text (not content) -> blocked.
  const offTextUuid = "22222222-2222-4222-8222-222222222222";
  const offTextMeta = path.join(cursorRoot, "chats", hashDir, offTextUuid, "meta.json");
  fs.mkdirSync(path.dirname(offTextMeta), { recursive: true });
  fs.writeFileSync(offTextMeta, JSON.stringify({ schemaVersion: 1, createdAtMs: oldMs, updatedAtMs: oldMs, hasConversation: true, cwd: ws }));
  writeJsonl(path.join(cursorRoot, "projects", "truncated-slug-abc", "agent-transcripts", offTextUuid, `${offTextUuid}.jsonl`), [
    { role: "user", message: { text: "<user_query>/everos:off</user_query>" } },
    { role: "user", message: { text: "private after text off" } },
  ]);

  const found = await discover(ws, ["cursor"], { recent: true, sourceRoots: { cursor: cursorRoot } });
  assert.deepEqual(found.items.map(i => i.id).sort(), [offUuid, offTextUuid, uuid]);
  assert.ok(found.warnings.some(w => /Cursor CLI sessions only/i.test(w)));

  const item = found.items.find(i => i.id === uuid);
  assert.equal(item.time, oldMs);
  const scan = await readSnapshot(item, ws, adapters.cursor.transcript);
  const tagged = adapters.cursor.transcript.scanToTaggedMessages(scan, { userId: "alice", agentId: "cursor" });
  assert.deepEqual(tagged.map(r => r.message.content), ["fix login", "done"]);
  assert.equal(tagged[1].message.tool_calls[0].function.name, "read_file");

  assert.equal(await readSnapshot(found.items.find(i => i.id === offUuid), ws, adapters.cursor.transcript), null);
  assert.equal(await readSnapshot(found.items.find(i => i.id === offTextUuid), ws, adapters.cursor.transcript), null);

  // Updating meta.json invalidates stamp.
  fs.writeFileSync(metaFile, JSON.stringify({ schemaVersion: 1, createdAtMs: oldMs - 5000, updatedAtMs: oldMs + 5000, hasConversation: true, cwd: ws }));
  assert.notEqual(stamp(item), item.stamp);
});

// ---------------------------------------------------------------------------
// 7. Full preview -> start -> background worker run across all 5 new hosts
// ---------------------------------------------------------------------------

test("preview, start and worker upload succeed across Pi, OpenCode, DSH, Hermes and Cursor CLI in one batch", { skip: skipNode24 }, async t => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const root = mkdtemp(t, "everos-five-batch-");
  const ws = path.join(root, "workspace");
  fs.mkdirSync(ws);
  const oldMs = Date.now() - 120_000;
  const oldS = Math.floor(oldMs / 1000);
  const iso = ms => new Date(ms).toISOString();

  // Pi
  const piRoot = path.join(root, "pi");
  const piFile = path.join(piRoot, "sessions", "--ws--", "pi-batch.jsonl");
  writeJsonl(piFile, [
    { type: "session", version: 3, id: "pi-batch", timestamp: iso(oldMs), cwd: ws },
    { type: "message", id: "pm1", parentId: null, timestamp: iso(oldMs + 100), message: { role: "user", content: "pi hi", timestamp: oldMs + 100 } },
    { type: "message", id: "pm2", parentId: "pm1", timestamp: iso(oldMs + 200), message: { role: "assistant", content: [{ type: "text", text: "pi ok" }], timestamp: oldMs + 200 } },
  ]);
  setOldMtime(piFile);

  // OpenCode
  const ocRoot = path.join(root, "opencode");
  fs.mkdirSync(ocRoot);
  const ocDb = new DatabaseSync(path.join(ocRoot, "opencode.db"));
  ocDb.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `);
  ocDb.prepare("INSERT INTO session VALUES (?,?,?,?,?,?,?,?)").run("oc-batch", "p", null, ws, "OC", null, oldMs, oldMs + 200);
  ocDb.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run("om1", "oc-batch", oldMs + 100, oldMs + 100, JSON.stringify({ role: "user", time: { created: oldMs + 100 } }));
  ocDb.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run("op1", "om1", "oc-batch", oldMs + 100, oldMs + 100, JSON.stringify({ type: "text", text: "oc hi" }));
  ocDb.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run("om2", "oc-batch", oldMs + 200, oldMs + 200, JSON.stringify({ role: "assistant", time: { created: oldMs + 200, completed: oldMs + 200 } }));
  ocDb.prepare("INSERT INTO part VALUES (?,?,?,?,?,?)").run("op2", "om2", "oc-batch", oldMs + 200, oldMs + 200, JSON.stringify({ type: "text", text: "oc ok" }));
  ocDb.close();

  // DSH
  const dshRoot = path.join(root, "dsh");
  const dshFile = path.join(dshRoot, "sessions", "--ws--", "session-dsh-batch", "session.v4.jsonl.zstd");
  writeMultiFrameZstd(dshFile, [
    [{ type: "session", version: 4, id: "session-dsh-batch", createdAt: oldMs, cwd: ws, delegationDepth: 0 }],
    [{ type: "user/message", seq: 0, time: oldMs + 100, data: { role: "user", id: "dm1", source: { kind: "user" }, content: [{ type: "text", text: "dsh hi" }] } }],
    [{ type: "assistant/message", seq: 1, time: oldMs + 200, data: { message: { id: "dm2", role: "assistant", content: [{ type: "text", text: "dsh ok" }] } } }],
  ]);
  setOldMtime(dshFile);

  // Hermes
  const hermesRoot = path.join(root, "hermes");
  fs.mkdirSync(hermesRoot);
  const hDb = new DatabaseSync(path.join(hermesRoot, "state.db"));
  hDb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, session_key TEXT, model_config TEXT, parent_session_id TEXT, started_at REAL, ended_at REAL, end_reason TEXT, cwd TEXT, title TEXT, last_activity_at REAL, hidden INTEGER DEFAULT 0, rewind_count INTEGER DEFAULT 0, transcript_revision INTEGER DEFAULT 0);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, timestamp REAL, _compressed_summary INTEGER DEFAULT 0, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0, display_order INTEGER, message_uid TEXT);
  `);
  hDb.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("hermes-batch", "cli", null, "{}", null, oldS, oldS + 2, null, ws, "Hermes", oldS + 2, 0, 0, 0);
  hDb.prepare("INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?,?,?,?,?)").run("hermes-batch", "user", "hermes hi", oldS + 1, "hm1");
  hDb.prepare("INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?,?,?,?,?)").run("hermes-batch", "assistant", "hermes ok", oldS + 2, "hm2");
  hDb.close();

  // Cursor CLI
  const cursorRoot = path.join(root, "cursor");
  const curId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const curMeta = path.join(cursorRoot, "chats", createHash("md5").update(ws).digest("hex"), curId, "meta.json");
  fs.mkdirSync(path.dirname(curMeta), { recursive: true });
  fs.writeFileSync(curMeta, JSON.stringify({ schemaVersion: 1, createdAtMs: oldMs, updatedAtMs: oldMs + 200, hasConversation: true, cwd: ws }));
  const curFile = path.join(cursorRoot, "projects", "ws", "agent-transcripts", curId, `${curId}.jsonl`);
  writeJsonl(curFile, [
    { role: "user", message: { content: [{ type: "text", text: "<user_query>cursor hi</user_query>" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "cursor ok" }] } },
  ]);
  setOldMtime(curMeta); setOldMtime(curFile);

  const engine = await createFakeImportEngine(t);
  const sourcesFile = path.join(root, "sources.json");
  fs.writeFileSync(sourcesFile, JSON.stringify({
    pi: piRoot, opencode: ocRoot, dsh: dshRoot, hermes: hermesRoot, cursor: cursorRoot,
  }));
  const syncStateDir = path.join(root, "sync-states");
  const pluginDataDir = path.join(root, "plugin-data");
  const env = {
    HOME: root,
    EVEROS_URL: engine.url,
    EVEROS_KEY: KEY,
    EVEROS_HISTORY_SOURCES: sourcesFile,
    EVEROS_AUTH__CLIENT_CONFIG: path.join(root, "client.json"),
    EVEROS_SYNC_STATE_DIR: syncStateDir,
    PLUGIN_DATA: pluginDataDir,
  };
  fs.writeFileSync(env.EVEROS_AUTH__CLIENT_CONFIG, JSON.stringify({ url: engine.url, key: KEY }));
  // Pre-existing Hermes Python plugin control file binding hermes-batch to personal + custom engine_id
  // exercises worker.mjs persisting bridged Hermes bindings into item.dataDir without failing auth check.
  const hermesStateDir = path.join(root, "hermes-session-state");
  fs.mkdirSync(hermesStateDir, { recursive: true });
  fs.writeFileSync(
    path.join(hermesStateDir, `${createHash("sha256").update("hermes-batch").digest("hex")}.json`),
    JSON.stringify({
      version: 1,
      upload: true,
      privacy_gen: 0,
      destination: "personal",
      connection: createHash("sha256").update(JSON.stringify([engine.url, KEY])).digest("hex"),
      engine_id: "hermes-batch-r2",
      sent: {},
      pending: {},
    }),
  );
  const prevEnv = {
    EVEROS_URL: process.env.EVEROS_URL,
    EVEROS_KEY: process.env.EVEROS_KEY,
    EVEROS_HISTORY_SOURCES: process.env.EVEROS_HISTORY_SOURCES,
    EVEROS_AUTH__CLIENT_CONFIG: process.env.EVEROS_AUTH__CLIENT_CONFIG,
    EVEROS_SYNC_STATE_DIR: process.env.EVEROS_SYNC_STATE_DIR,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
  };
  Object.assign(process.env, {
    EVEROS_URL: engine.url,
    EVEROS_KEY: KEY,
    EVEROS_HISTORY_SOURCES: sourcesFile,
    EVEROS_AUTH__CLIENT_CONFIG: env.EVEROS_AUTH__CLIENT_CONFIG,
    EVEROS_SYNC_STATE_DIR: syncStateDir,
    PLUGIN_DATA: pluginDataDir,
  });
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const ctx = taskContext("pi", env);
  const sources = ["cursor", "dsh", "hermes", "opencode", "pi"];
  const found = await discover(null, sources, {
    sourceRoots: ctx.sourceRoots, locationsSince: Date.now() - 30 * 86400000,
  });
  assert.deepEqual(found.locations.map(location => location.directory), [ws]);
  assert.deepEqual(found.locations[0].keys.map(key => key.split(":")[0]).sort(), sources,
    JSON.stringify(found.warnings));
  const prev = await preview(ctx, ws, 7);
  assert.equal(prev.sessions.length, 5, JSON.stringify(prev));
  assert.deepEqual(prev.sessions.map(s => s.host).sort(), ["cursor", "dsh", "hermes", "opencode", "pi"]);
  for (const s of prev.sessions) {
    assert.equal(s.blocked, undefined, `${s.host}: ${s.blocked}`);
    assert.equal(s.messages_total, 2, `${s.host} message count`);
  }

  const started = await start(ctx, prev.preview_id, prev.sessions.map(s => ({ source_key: s.source_key, destination: "personal" })));
  assert.equal(started.state, "queued");
  await run(ctx);

  const batch = engine.imports.get(started.id);
  for (const s of batch.sessions) {
    assert.equal(s.upload_state, "uploaded", `${s.host}: ${JSON.stringify(s)}`);
    assert.equal(s.messages_confirmed, 2);
    if (s.host === "hermes") assert.equal(s.session_id, "hermes-batch-r2");
    const eng = engine.sessions.get(s.session_id);
    assert.equal(eng.agent, s.host);
    assert.equal(eng.turns.length, 2);
    assert.ok(eng.closed_at);
  }
  const { task } = localTasks(ctx)[0];
  for (const entry of task.entries) {
    const local = readStateDetail(entry.dataDir, entry.id);
    assert.ok(local.ok && !local.missing, entry.host);
    assert.equal(local.state.wrote, false, entry.host + " needs no second seal after import");
  }
});

// ---------------------------------------------------------------------------
// 8. Hermes post-preview /everos:personal & compression rotation fence in worker
// ---------------------------------------------------------------------------

test("Hermes worker aborts without sending when /everos:personal or compression rotation happens after preview", { skip: skipNode24 }, t => hermesFence(t));

for (const step of ["check", "fail"]) {
  const point = step === "check" ? "status check" : "failure report";
  test(`Hermes sends nothing across an interrupted ${point} and explicit resume`, { skip: skipNode24 }, t => hermesFence(t, step));
}

async function hermesFence(t, interrupt) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const root = mkdtemp(t, "everos-hermes-fence-");
  const ws = path.join(root, "workspace");
  fs.mkdirSync(ws);
  const oldS = Math.floor((Date.now() - 120_000) / 1000);
  const hermesRoot = path.join(root, "hermes");
  fs.mkdirSync(hermesRoot);
  const dbPath = path.join(hermesRoot, "state.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, session_key TEXT, model_config TEXT, parent_session_id TEXT, started_at REAL, ended_at REAL, end_reason TEXT, cwd TEXT, title TEXT, last_activity_at REAL, hidden INTEGER DEFAULT 0, rewind_count INTEGER DEFAULT 0, transcript_revision INTEGER DEFAULT 0);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, timestamp REAL, _compressed_summary INTEGER DEFAULT 0, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0, display_order INTEGER, message_uid TEXT);
  `);
  const insS = db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const insM = db.prepare("INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?,?,?,?,?)");
  insS.run("h-personal-race", "cli", null, "{}", null, oldS, oldS + 2, null, ws, "PersonalRace", oldS + 2, 0, 0, 0);
  insM.run("h-personal-race", "user", "keep personal", oldS + 1, "pr-1");
  insM.run("h-personal-race", "assistant", "ok", oldS + 2, "pr-2");
  insS.run("h-rotate-race", "cli", null, "{}", null, oldS, oldS + 2, null, ws, "RotateRace", oldS + 2, 0, 0, 0);
  insM.run("h-rotate-race", "user", "before rotate", oldS + 1, "rr-1");
  insM.run("h-rotate-race", "assistant", "ok", oldS + 2, "rr-2");

  let interrupted = false;
  const engine = await createFakeImportEngine(t, {
    projects: [{ id: "proj-fence", name: "Fence", access: "member", anchors: [{ kind: "path", value: ws }] }],
    rejectImport(method, body, batch) {
      // Interrupt the second entry after the first refusal has reached the server.
      if (!interrupt || interrupted || !batch.sessions.some(s => s.upload_state === "failed")) return false;
      if ((method === "GET" ? "check" : body.action) !== interrupt) return false;
      interrupted = true;
      return true;
    },
  });
  const sourcesFile = path.join(root, "sources.json");
  fs.writeFileSync(sourcesFile, JSON.stringify({ hermes: hermesRoot }));
  const cfgPath = path.join(root, "client.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ url: engine.url, key: KEY }));
  const syncStateDir = path.join(root, "sync-states");
  const pluginDataDir = path.join(root, "plugin-data");
  const env = {
    HOME: root,
    EVEROS_URL: engine.url,
    EVEROS_KEY: KEY,
    EVEROS_HISTORY_SOURCES: sourcesFile,
    EVEROS_AUTH__CLIENT_CONFIG: cfgPath,
    EVEROS_SYNC_STATE_DIR: syncStateDir,
    PLUGIN_DATA: pluginDataDir,
  };
  const prevEnv = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    db.close();
  });

  const ctx = taskContext("hermes", env);
  const prev = await preview(ctx, ws, 7);
  assert.equal(prev.sessions.length, 2);
  const started = await start(ctx, prev.preview_id, prev.sessions.map(s => ({
    source_key: s.source_key, destination: "project", project_id: "proj-fence",
  })));

  // Mutation A: user runs /everos:personal on h-personal-race AFTER preview/start confirmation.
  const stateDir = path.join(root, "hermes-session-state");
  fs.mkdirSync(stateDir, { recursive: true });
  const conn = createHash("sha256").update(JSON.stringify([engine.url, KEY])).digest("hex");
  fs.writeFileSync(
    path.join(stateDir, `${createHash("sha256").update("h-personal-race").digest("hex")}.json`),
    JSON.stringify({ version: 1, upload: true, privacy_gen: 1, destination: "personal", connection: conn, engine_id: "h-personal-race", sent: {}, pending: {} }),
  );

  // Mutation B: h-rotate-race rotates to compression child h-rotate-child with upload=false AFTER preview/start.
  db.prepare("UPDATE sessions SET end_reason = 'compression' WHERE id = 'h-rotate-race'").run();
  insS.run("h-rotate-child", "cli", null, "{}", "h-rotate-race", oldS + 10, null, null, ws, "RotateRace", oldS + 12, 0, 0, 0);
  fs.writeFileSync(
    path.join(stateDir, `${createHash("sha256").update("h-rotate-child").digest("hex")}.json`),
    JSON.stringify({ version: 1, upload: false, privacy_gen: 1, destination: "auto", connection: conn, engine_id: "h-rotate-child", sent: {}, pending: {} }),
  );

  const batch = engine.imports.get(started.id);
  function assertNothingSent() {
    const writes = engine.requests.filter(r => r.method === "POST" &&
      ["/api/v3/sessions", "/api/v3/memories/add"].includes(r.path));
    assert.equal(writes.length, 0);
    for (const s of batch.sessions) {
      assert.equal(s.messages_confirmed, 0);
      assert.equal(engine.sessions.has(s.session_id), false);
    }
  }
  await run(ctx);
  assertNothingSent();
  if (interrupt) {
    assert.ok(interrupted);
    const { task } = localTasks(ctx)[0];
    assert.equal(task.state, "interrupted");
    assert.equal(task.pending_report?.action, interrupt === "fail" ? "fail" : undefined);
    assert.deepEqual(batch.sessions.map(s => s.upload_state).sort(), ["failed", "pending"]);
    await resume(ctx, started.id);
    await run(ctx);
    assertNothingSent();
  }
  const { task } = localTasks(ctx)[0];
  assert.equal(task.state, "uploaded", `Worker ${task.state}, pending report ${task.pending_report?.action ?? "none"}`);
  assert.equal(task.pending_report, undefined);
  for (const s of batch.sessions) {
    assert.equal(s.upload_state, "failed", `${s.source_session_id} refusal must reach the import batch`);
  }
}

test("no-Git cold start separates directory discovery, recent review and confirmed upload", async t => {
  const { projectTool } = await import("../scripts/history/project-interaction.mjs");
  const root = mkdtemp(t, "everos-invited-history-");
  const engine = await createFakeImportEngine(t, {
    projects: [{ id: "bank", name: "Example Bank", access: "member", anchors: [] }],
  });
  const original = process.env;
  process.env = {
    PATH: original.PATH, HOME: root, EVEROS_KEY: KEY, EVEROS_URL: engine.url,
    EVEROS_HISTORY_SOURCES: path.join(root, "sources.json"), PLUGIN_DATA: path.join(root, "data"),
    EVEROS_AUTH__CLIENT_CONFIG: path.join(root, "client.json"),
  };
  t.after(() => { process.env = original; });
  const source = path.join(root, "codex");
  fs.writeFileSync(process.env.EVEROS_HISTORY_SOURCES, JSON.stringify({ codex: source }));
  fs.writeFileSync(process.env.EVEROS_AUTH__CLIENT_CONFIG, JSON.stringify({ url: engine.url, key: KEY }));
  const record = (id, folder, days) => {
    const cwd = path.join(root, folder);
    fs.mkdirSync(cwd, { recursive: true });
    const file = path.join(source, "sessions", "rollout-" + id + ".jsonl");
    const age = days * 86400000, timestamp = new Date(Date.now() - age).toISOString();
    writeJsonl(file, [
      { type: "session_meta", payload: { id, cwd, timestamp } },
      { type: "response_item", timestamp, payload: { type: "message", role: "user",
        content: [{ type: "input_text", text: "Describe the bank transfer workflow for " + id }] } },
    ]);
    setOldMtime(file, age);
  };
  record("accepted", "payments", 1);
  record("declined", "payments", 2);
  record("stale", "design", 15);
  record("archive", "archive", 31);
  record("current", "invitation", 1);
  const answers = [0, 0, 0, 1, 0]; // discovery, folders, first session, second session, batch
  const { run: handle } = projectTool({
    host: "codex", ask: () => answers.shift(), launch: () => {},
  });
  const call = (action, args) => handle({ project_id: "bank", action, ...args }, { sessionId: "current" });
  const intro = await call("context");
  assert.equal(intro.ok, true, intro.message);
  assert.equal(intro.data.background.source, "name");
  const offer = await call("offer");
  assert.equal(offer.ok, true, offer.message);
  assert.deepEqual(offer.data.candidates.map(c => [c.label, c.recent_sessions]), [["payments", 2], ["design", 1]]);
  const review = await call("preview", { locations: [1, 2] });
  assert.equal(review.ok, true, review.message);
  assert.deepEqual(review.data.manual_numbers, [1, 2]);
  assert.equal(review.data.total, 2);
  assert.equal(engine.imports.size, 0);
  const batch = await call("import", { preview_id: review.data.preview_id, numbers: [1, 2] });
  assert.equal(batch.ok, true, batch.message);
  assert.deepEqual(answers, []);
  const registered = engine.imports.get(batch.data.id);
  assert.deepEqual(registered.sessions.map(s => s.source_session_id), ["accepted"]);
  assert.ok(!JSON.stringify(registered).includes(root));
  const ctx = taskContext("codex");
  await run(ctx);
  const [item] = registered.sessions;
  assert.equal(item.upload_state, "uploaded", JSON.stringify(localTasks(ctx).map(({ task }) =>
    [task.error, task.entries.map(e => e.error)])));
  assert.equal(item.messages_confirmed, 1);
  assert.equal(engine.sessions.size, 1);
  assert.equal(engine.sessions.get(item.session_id).project_id, "bank");
});
