import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import test from "node:test";
import { discover, hosts } from "../scripts/history/catalog.mjs";
import { loadConfig } from "../codex/hooks/scripts/lib/config.js";
import { atomicJson, destination, inspectDirectory, manifestPath, preview, safeLabel, snapshotMessages, start } from "../scripts/history/tasks.mjs";
import { createClient } from "../claude-code/hooks/scripts/lib/everos.js";
import { startFakeEngine, KEY } from "../claude-code/tests/helpers/fake-engine.js";
import { adapters } from "../scripts/history/adapters.mjs";
import { readSnapshot } from "../scripts/history/transfer.mjs";
import { stamp } from "../scripts/history/catalog.mjs";
import { sandbox, runHookScript } from "../codex/tests/helpers/run-hook.js";
import { transcript } from "../codex/tests/helpers/sync-transcript.js";
import { readState, updateState, connectionKey } from "../codex/hooks/scripts/lib/state.js";
import { hasPendingSyncIntent } from "../codex/hooks/scripts/lib/compaction.js";

test("recent history uses last activity, not the session header", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "everos-history-"));
  const previous = hosts.codex;
  hosts.codex = root;
  try {
    let workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    workspace = fs.realpathSync(workspace);
    fs.mkdirSync(path.join(root, "sessions"));
    const recent = "2026-12-16T00:00:00Z";
    fs.writeFileSync(path.join(root, "sessions", "rollout-one.jsonl"), [
      { type: "session_meta", payload: { id: "one", cwd: workspace, timestamp: "2026-10-01T00:00:00Z" } },
      { type: "response_item", timestamp: recent, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "recent turn" }] } },
      { type: "event_msg", timestamp: "2026-12-17T00:00:00Z", payload: { type: "token_count" } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    const found = await discover(workspace, ["codex"], { recent: true });
    assert.equal(found.items.length, 1);
    assert.equal(found.items[0].time, Date.parse(recent));
  } finally {
    hosts.codex = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("initiating host selects its own assistant connection", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "everos-history-"));
  try {
    for (const host of ["claude-code", "codex", "cursor", "antigravity", "opencode", "pi", "dsh", "hermes"]) {
      const dir = path.join(root, ".config", "everos2", "assistants", host);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "client.json"), JSON.stringify({ url: `http://${host}.test`, key: host, subject: host }));
    }
    for (const host of ["claude-code", "codex", "cursor", "antigravity", "opencode", "pi", "dsh", "hermes"]) {
      const config = loadConfig({ HOME: root }, { assistant: host });
      assert.equal(config.url, `http://${host}.test`);
      assert.equal(config.subject, host);
      assert.equal(config.dataDir, path.join(root, ".everos2", "plugins", host));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("existing identity and explicit personal binding precede workspace matches", async t => {
  const engine = await startFakeEngine({ projects: [{ id: "P", name: "P", access: "member" }] });
  t.after(() => engine.close());
  const client = createClient({ url: engine.url, key: KEY });
  await client.openSession({ id: "bound", project_id: "P", agent: { name: "codex" } });
  const existing = await destination(client, { id: "bound", cwd: "/no-such-workspace" }, {}, {}, []);
  assert.equal(existing.project_id, "P");
  assert.equal(existing.fixed, true);
  await assert.rejects(destination(client, { id: "bound" }, { destination: "personal" }, {}, []), /conflicts/);
  const personal = await destination(client, { id: "personal" }, { destination: "personal" }, {}, []);
  assert.equal(personal.destination, "personal");
  assert.equal(personal.fixed, true);
  assert.equal(engine.requests.filter(r => r.method === "POST").length, 1);
});

test("a session spanning two workspace projects needs a destination choice", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "everos-history-projects-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const roots = ["one", "two"].map(name => { const p = path.join(root, name); fs.mkdirSync(p); return fs.realpathSync(p); });
  // Give each workspace a stable root even with TMPDIR inside a development checkout.
  for (const cwd of roots) execFileSync("git", ["init", "--quiet", cwd]);
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const client = createClient({ url: engine.url, key: KEY });
  const projects = roots.map((value, i) => ({ id: `P${i}`, name: `P${i}`, anchors: [{ kind: "path", value }] }));
  const result = await destination(client, { id: "multiple", workspaces: roots }, {}, {}, projects);
  assert.equal(result.destination, "pending");
  assert.deepEqual(result.candidates.map(p => p.id), ["P0", "P1"]);
  assert.equal(engine.requests.filter(r => r.method === "POST").length, 0);
  const mixed = await destination(client, { id: "mixed", workspaces: roots }, {}, {}, projects.slice(0, 1));
  assert.equal(mixed.destination, "pending");
  const missing = await destination(client, { id: "missing", cwd: path.join(root, "deleted") }, {}, {}, []);
  assert.equal(missing.destination, "pending");
  const unique = await destination(client, { id: "unique", cwd: roots[0] }, {}, {}, projects);
  assert.equal(unique.project_id, "P0");
  assert.equal(inspectDirectory(roots[0], projects, true).root, roots[0]);
  assert.deepEqual(unique.evidence[0].matches[0].anchors, [{ kind: "path", value: safeLabel(roots[0]) }]);
});

test("identical shortened history labels still match distinct, full workspace anchors", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-long-roots-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = fs.realpathSync(dir);
  const prefix = "x".repeat(Math.max(1, 160 - root.length));
  const projects = ["one", "two"].map(id => {
    const value = path.join(root, prefix + id);
    execFileSync("git", ["init", "--quiet", value]);
    return { id, name: id, anchors: [{ kind: "path", value }] };
  });
  const labels = projects.map(({ id, anchors }) => {
    const cwd = anchors[0].value;
    const evidence = inspectDirectory(cwd, projects, true);
    assert.equal(evidence.root, cwd);
    assert.deepEqual(evidence.matches.map(match => match.id), [id]);
    const label = evidence.matches[0].anchors[0].value;
    assert.ok(label.length <= 160);
    return label;
  });
  assert.equal(labels[0], labels[1]);
});

test("macOS system aliases match a canonical workspace without widening to parent paths", { skip: process.platform !== "darwin" }, async t => {
  const dir = fs.mkdtempSync("/tmp/everos-history-alias-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const client = { getSession: async () => null };
  const item = { id: "aliased", cwd: fs.realpathSync(dir) };
  const project = (id, value) => ({ id, name: id, anchors: [{ kind: "path", value }] });
  const projects = [project("P", dir), project("parent", "/tmp")];
  const result = await destination(client, item, {}, {}, projects);
  assert.equal(result.project_id, "P");
  const conflict = await destination(client, item, {}, {}, [...projects, project("Q", item.cwd)]);
  assert.equal(conflict.destination, "pending");
});

test("recent history never guesses missing activity from metadata or file time", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "everos-history-time-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = fs.realpathSync(root);
  fs.mkdirSync(path.join(root, "sessions"));
  fs.writeFileSync(path.join(root, "sessions", "rollout-unknown.jsonl"), [
    { type: "session_meta", payload: { id: "unknown", cwd: workspace, timestamp: new Date().toISOString() } },
    { type: "response_item", timestamp: "invalid", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "untimed" }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const found = await discover(workspace, ["codex"], { recent: true, sourceRoots: { codex: root } });
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].time, null);
  assert.equal(found.items[0].time_unknown, true);
  const legacy = await discover(workspace, ["codex"], { sourceRoots: { codex: root } });
  assert.ok(Number.isFinite(legacy.items[0].time));
});

test("a frozen import preserves later history and does not block live capture", async t => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const config = loadConfig(box.env), client = createClient(config);
  const history = transcript(box.home), sid = "frozen-import";
  history.turn("before-preview");
  const before = await adapters.codex.transcript.scanCompactions(history.file);
  const selected = adapters.codex.transcript.scanToTaggedMessages(before, {
    userId: "alice", agentId: "codex", includeCompactions: "all",
  }).map(t => t.message.message_id);
  fs.appendFileSync(history.file, JSON.stringify({ type: "compacted", timestamp: "2026-12-08T00:00:03Z", payload: {} }) + "\n");
  history.turn("after-preview");
  const scan = await adapters.codex.transcript.scanCompactions(history.file);
  await client.openSession({ id: sid, project_id: null, agent: { name: "codex" } });
  updateState(box.dataDir, sid, { upload: true, destination: "personal", personalConfirmed: true,
    engineSessionId: sid, privacyGen: 1, connKey: connectionKey(config),
    pendingCompactions: scan.compactions.map(c => c.id), allowedTurns: ["unselected-context"], allowedTurnsPath: history.file });
  let sent;
  await adapters.codex.syncHistory(client, sid, { cwd: box.home, transcript_path: history.file }, {
    config, debug: () => {}, snapshot: scan, messageIds: selected, onSynced: n => { sent = n; },
  }, undefined, 1, 0);
  const state = readState(box.dataDir, sid);
  assert.equal(sent, 2);
  assert.equal(hasPendingSyncIntent(state, scan, history.file), false);
  assert.equal(state.privacyFloor.entryIndex, before.lastEntryIndex);
  assert.deepEqual(state.pendingCompactions, scan.compactions.map(c => c.id));
  assert.ok(state.allowedTurns.includes("unselected-context"));
  assert.deepEqual(engine.sessions.get(sid).turns.map(t => t.content), ["question before-preview", "answer before-preview"]);
  history.turn("future-turn");
  const hook = await runHookScript("hooks/scripts/capture.js", { session_id: sid, cwd: box.home,
    transcript_path: history.file, turn_id: "future-turn", hook_event_name: "Stop" }, box.env);
  assert.equal(hook.code, 0, hook.stderr);
  assert.ok(engine.sessions.get(sid).turns.some(t => t.content === "answer future-turn"));
});

test("all skipped creates no batch and an existing binding cannot be changed", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-history-choices-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const context = { dir, fingerprint: "isolated", host: "codex" };
  atomicJson(manifestPath(context, "previews", "preview"), { ...context, entries: [{ source_key: "one", project_id: "P", fixed: true }] });
  assert.equal((await start(context, "preview", [{ source_key: "one", destination: "skip" }])).state, "empty");
  assert.equal(fs.existsSync(path.join(dir, "tasks")), false);
  await assert.rejects(start(context, "preview", [{ source_key: "one", destination: "personal" }]), /cannot move/);
  await assert.rejects(start(context, "preview", [{ source_key: "unknown", destination: "personal" }]), /outside/);
});

test("an old engine fails before scanning, registering or uploading", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-history-old-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  for (let days = 1; days <= 7; days++) {
    engine.requests.length = 0;
    await assert.rejects(preview({ dir, config: { url: engine.url, key: KEY }, sourceRoots: {} }, dir, days), /needs an upgrade/);
    assert.deepEqual(engine.requests.map(r => [r.method, r.path]), [["GET", "/api/v3/me"], ["GET", "/api/v3/imports"]]);
  }
});

test("invalid or over-seven-day ranges fail before any connection or local scan", async () => {
  for (const days of [0, -1, 8, 30, 1.5, NaN, Infinity, true, "2"]) {
    await assert.rejects(preview({}, "/unused", days), /whole number from 1 to 7/);
  }
});

test("recent AGY discovery retains every workspace and full-log privacy checks", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "everos-history-agy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(workspace); fs.mkdirSync(elsewhere);
  const source = path.join(root, "desktop");
  const logs = path.join(source, "brain", "agy-one", ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  const now = new Date().toISOString();
  const rows = [
    { type: "USER_INPUT", content: "<USER_REQUEST>source fixture</USER_REQUEST>", step_index: 0, created_at: now },
    { type: "PLANNER_RESPONSE", content: "full answer", step_index: 1, created_at: now },
  ];
  const full = path.join(logs, "transcript_full.jsonl");
  const write = value => value.map(r => JSON.stringify(r)).join("\n") + "\n";
  fs.writeFileSync(full, write(rows));
  fs.writeFileSync(path.join(logs, "transcript.jsonl"), write([rows[0], { ...rows[1], content: "partial", truncated_fields: ["content"] }]));
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path.join(source, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries(conversation_id,workspace_uris,last_modified_time,title,parent_conversation_id)");
  db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?)").run("agy-one", JSON.stringify([workspace, elsewhere].map(p => pathToFileURL(p).href)), now, "Fixture", "");
  db.close();
  const sourceRoots = { antigravity: [source, source] };
  const meta = await discover(null, ["antigravity"], { sourceRoots, locationsSince: Date.now() - 86400000 });
  assert.deepEqual(meta.locations.map(row => row.directory).sort(), [workspace, elsewhere].sort());
  assert.ok(meta.locations.every(row => row.keys.length === 1));
  assert.doesNotMatch(JSON.stringify(meta), /Fixture|source fixture|full answer/);
  const found = await discover(fs.realpathSync(workspace), ["antigravity"], { recent: true, sourceRoots });
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].workspaces.length, 2);
  assert.deepEqual(found.warnings, []);
  const scan = await readSnapshot(found.items[0], fs.realpathSync(workspace), adapters.antigravity.transcript);
  const messages = adapters.antigravity.transcript.scanToTaggedMessages(scan, { userId: "user", agentId: "antigravity" });
  assert.ok(messages.some(m => m.message.content === "full answer"));
  const legacy = await discover(fs.realpathSync(workspace), ["antigravity"], { sourceRoots });
  assert.equal(legacy.items.length, 0, "legacy personal CLI still requires all workspaces to match");
  fs.appendFileSync(full, write([{ ...rows[0], step_index: 2, content: "<USER_REQUEST>everos off</USER_REQUEST>" }]));
  assert.equal(await readSnapshot({ ...found.items[0], stamp: stamp(found.items[0].file) }, fs.realpathSync(workspace), adapters.antigravity.transcript), null);
});

test("recent compressed Codex history uses messages after an old header", { skip: !zlib.zstdCompressSync && "Node 24 is required for compressed history" }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "everos-history-zstd-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = fs.realpathSync(root);
  fs.mkdirSync(path.join(root, "archived_sessions"));
  const now = new Date().toISOString();
  const text = [
    { type: "session_meta", payload: { id: "compressed", cwd: workspace, timestamp: "2020-01-01T00:00:00Z" } },
    { type: "response_item", timestamp: now, payload: { type: "message", role: "user", content: [{ type: "input_text", text: "recent source" }] } },
  ].map(r => JSON.stringify(r)).join("\n") + "\n";
  fs.writeFileSync(path.join(root, "archived_sessions", "rollout-compressed.jsonl.zst"), zlib.zstdCompressSync(Buffer.from(text)));
  const found = await discover(workspace, ["codex"], { recent: true, sourceRoots: { codex: root } });
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].time, Date.parse(now));
  assert.deepEqual(found.warnings, []);
});

test("Codex history without payload.id gets deterministic gen_msg_ IDs through JSON preview roundtrip", async t => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const config = loadConfig(box.env), client = createClient(config);
  const file = path.join(box.home, "rollout-no-id.jsonl");
  const sid = "codex-no-id";
  const rows = [
    { type: "session_meta", payload: { id: sid, cwd: box.home, timestamp: "2026-12-16T00:00:00Z" } },
    { type: "response_item", timestamp: "2026-12-16T00:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "question without id" }] } },
    { type: "response_item", timestamp: "2026-12-16T00:00:02Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer without id" }] } },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  const scan = await adapters.codex.transcript.scanCompactions(file);
  const previewMsgs = snapshotMessages({ host: "codex", file }, scan, {}, config, 0);
  const frozenIds = JSON.parse(JSON.stringify(previewMsgs.map(m => m.message_id)));
  assert.equal(frozenIds.length, 2);
  assert.ok(frozenIds.every(id => typeof id === "string" && id.startsWith("gen_msg_")));

  await client.openSession({ id: sid, project_id: null, agent: { name: "codex" } });
  updateState(box.dataDir, sid, {
    upload: true, destination: "personal", personalConfirmed: true,
    engineSessionId: sid, privacyGen: 1, connKey: connectionKey(config),
  });
  let sent = 0;
  await adapters.codex.syncHistory(client, sid, { cwd: box.home, transcript_path: file }, {
    config, debug: () => {}, snapshot: scan, messageIds: frozenIds, onSynced: n => { sent = n; },
  }, undefined, 1, 0);
  assert.equal(sent, 2);
  assert.deepEqual(engine.sessions.get(sid).turns.map(m => m.message_id), frozenIds);
});

test("folder discovery groups recorded Claude and WorkBuddy paths without sharing log text", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "history-locations-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  const sourceRoots = {};
  for (const host of ["claude-code", "workbuddy"]) {
    const dir = path.join(root, host, "projects", "opaque");
    sourceRoots[host] = path.join(root, host);
    fs.mkdirSync(dir, { recursive: true });
    const row = { type: host === "workbuddy" ? "message" : "user", role: "user",
      cwd, sessionId: "same", content: "private conversation", timestamp: new Date().toISOString() };
    fs.writeFileSync(path.join(dir, "same.jsonl"), JSON.stringify(row) + "\n");
  }
  const found = await discover(null, Object.keys(sourceRoots), { sourceRoots, locationsSince: Date.now() - 86400000 });
  assert.deepEqual(found.locations, [{ directory: cwd, keys: ["claude-code:same", "workbuddy:same"] }]);
  assert.doesNotMatch(JSON.stringify(found), /private conversation/);
});
