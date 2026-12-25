// The workspace CLI must select locally before it sends anything to the engine.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";

const script = fileURLToPath(new URL("../../scripts/history/index.mjs", import.meta.url));
const run = promisify(execFile);
const timestamp = "2026-11-03T08:17:00.000Z";
const skip = Number(process.versions.node.split(".")[0]) < 24 && "history CLI uses Node 24";

function write(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  fs.writeFileSync(file, file.endsWith(".zst") ? zlib.zstdCompressSync(bytes) : bytes);
}

function codex(home, cwd, id, { compressed = false, source = "cli", prompt = "private question", many = 1 } = {}) {
  const file = path.join(home, ".codex", compressed ? "archived_sessions" : "sessions/2026/11/03",
    "rollout-" + id + ".jsonl" + (compressed ? ".zst" : ""));
  const message = (role, i, text) => ({
    timestamp, type: "response_item",
    payload: { id: "msg" + i, role, type: "message", turn_id: "t" + i, content: [{ type: "input_text", text }] },
  });
  write(file, [
    { timestamp, type: "session_meta", payload: { id, cwd, source } },
    ...Array.from({ length: many }, (_, i) => message("user", i, prompt)),
    { timestamp, type: "compacted", payload: { id: "cp" } },
    message("assistant", many, "private answer"),
  ]);
  return file;
}

function claude(home, cwd, id) {
  write(path.join(home, ".claude/projects/p", id + ".jsonl"), [
    { type: "queue-operation", sessionId: id, timestamp },
    ...["user", "assistant"].map(role => ({
      cwd, type: role, sessionId: id, timestamp, promptId: "prompt1", uuid: "uuid-" + role,
      message: { role, content: role + " private text" },
    })),
  ]);
}

function agy(home, cwd) {
  const dir = path.join(home, ".gemini/antigravity-cli");
  const log = path.join(dir, "brain/agy01/.system_generated/logs");
  const records = [
    { type: "USER_INPUT", content: "<USER_REQUEST>private question</USER_REQUEST>" },
    { type: "CHECKPOINT", content: "<summary>progress</summary>" },
    { type: "PLANNER_RESPONSE", content: "complete answer" },
  ].map((row, step_index) => ({ ...row, created_at: timestamp, step_index }));
  write(path.join(log, "transcript_full.jsonl"), records);
  records[2].content = "partial";
  records[2].truncated_fields = ["content"];
  write(path.join(log, "transcript.jsonl"), records);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path.join(dir, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries(conversation_id,workspace_uris,last_modified_time,title,parent_conversation_id)");
  db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?)")
    .run("agy01", JSON.stringify([pathToFileURL(cwd).href]), timestamp, "Review", "");
  db.close();
}

async function setup(t, options) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sync-"));
  const root = path.join(home, "project");
  fs.mkdirSync(path.join(root, "nested"), { recursive: true });
  const server = await startFakeEngine(options);
  t.after(async () => { await server.close(); fs.rmSync(home, { recursive: true, force: true }); });
  async function cli(...args) {
    const env = { HOME: home, PATH: process.env.PATH, EVEROS_URL: server.url, EVEROS_KEY: KEY, EVEROS_PLUGIN_MEMORY: "agent_memory" };
    try {
      const out = await run(process.execPath, [script, ...args], { cwd: root, env, timeout: 10000 });
      return { ...out, code: 0 };
    } catch (error) { return error; }
  }
  return { home, root, server, cli };
}

test("offline inventory respects descendants, subagents, archives, duplicate files and explicit confirmation", { skip }, async t => {
  const { home, root, cli, server } = await setup(t);
  claude(home, root, "cc01");
  codex(home, path.join(root, "nested"), "cx01", { compressed: true });
  codex(home, root, "cx01");
  codex(home, root + "-other", "sibling");
  codex(home, root, "agent01", { source: { subagent: {} } });
  agy(home, root);
  for (const args of [["--list"], ["--all", "--dry-run"], ["--workspace", root, "--list"]]) {
    const result = await cli(...args);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /3 session/);
    assert.doesNotMatch(result.stdout, /private question|private answer|private text|agent01|sibling/);
    assert.match(result.stdout, /claude-code:cc01/);
    assert.match(result.stdout, /codex:cx01/);
    assert.match(result.stdout, /antigravity:agy01/);
  }
  for (const args of [[], ["--all"], ["--yes"], ["--session", "cc01", "--all", "--yes"],
    ["--session", "cc01", "--session", "sibling", "--yes"], ["--session", "c", "--yes"]]) {
    assert.equal((await cli(...args)).code, 2, args.join(" "));
  }
  assert.equal(server.requests.length, 0);
  assert.ok(!fs.existsSync(path.join(home, ".codex/plugins")));
});

test("selected IDs and entire workspace use the original host IDs, restore compressed logs and seal idempotently", { skip }, async t => {
  const { home, root, cli, server } = await setup(t);
  codex(home, root, "cx01", { compressed: true });
  claude(home, root, "cc01");
  agy(home, root);
  const res = await cli("--session", "codex:cx0", "--session", "cc01", "--yes");
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.deepEqual([...server.sessions.keys()].sort(), ["cc01", "cx01"]);
  assert.deepEqual(server.sessions.get("cx01").turns.map(t => t.role), ["user", "compaction", "assistant"]);
  for (let i = 0; i < 2; i++) {
    const result = await cli(root, "--all", "--yes");
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /Synced 3/);
    assert.doesNotMatch(result.stdout, /private question|complete answer/);
  }
  for (const [id, host, count] of [["cc01", "claude-code", 2], ["cx01", "codex", 3], ["agy01", "antigravity", 3]]) {
    const s = server.sessions.get(id);
    assert.equal(s.agent, host);
    assert.equal(s.mode, "work");
    assert.equal(s.project_id, null);
    assert.ok(s.closed_at);
    assert.equal(s.turns.length, count);
  }
  assert.equal(server.sessions.get("agy01").turns.at(-1).content, "complete answer");
});

test("offline and gapped sessions, off in a recovered transcript and project sessions stay private", { skip }, async t => {
  const { home, root, cli, server } = await setup(t);
  const dir = path.join(home, ".codex/plugins/data/everos-everos2/state");
  fs.mkdirSync(dir, { recursive: true });
  for (const [id, state] of [["off", { upload: false }], ["gap", { upload: true, hadOffGap: true }],
    ["project", { destination: "project", boundProject: { id: "P", name: "Demo" } }], ["corrupt", { upload: 1 }]]) {
    codex(home, root, id);
    fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify(state));
  }
  codex(home, root, "forgotten", { prompt: "everos off" });
  codex(home, root, "forgotten-chip", { prompt: "[$everos:off](/Users/alice/.codex/plugins/cache/everos2/everos/2.0.0/skills/off/SKILL.md)" });
  codex(home, root, "ok");
  codex(home, root, "remote");
  server.sessions.set("remote", { id: "remote", subject_id: "alice", agent: "codex", project_id: "P", turns: [] });
  const result = await cli("--all", "--yes");
  assert.equal(result.code, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /Synced 1 .*skipped 7/);
  assert.deepEqual([...server.sessions.keys()].sort(), ["ok", "remote"]);
  assert.equal(server.sessions.get("remote").turns.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "off.json"))), { upload: false });
  assert.equal((await cli("--session", "gap", "--yes")).code, 1);
});

test("partial batch fails visibly and retry restores an uncommitted compaction without duplicating the first batch", { skip }, async t => {
  const { home, root, cli, server } = await setup(t);
  codex(home, root, "cx01", { many: 500, compressed: true });
  server.setFailAdd(body => body.messages.some(m => m.role === "compaction") ? "fail" : "ok");
  const first = await cli("--all", "--yes");
  assert.equal(first.code, 1);
  assert.match(first.stderr, /503/);
  assert.equal(server.sessions.get("cx01").turns.length, 500);
  assert.equal(server.sessions.get("cx01").closed_at, null);
  server.setFailAdd(null);
  const second = await cli("--all", "--yes");
  assert.equal(second.code, 0, second.stderr);
  assert.equal(server.sessions.get("cx01").turns.length, 502);
  assert.ok(server.sessions.get("cx01").closed_at);
});

test("a conflicting workspace or a malformed transcript fails before any messages are posted", { skip }, async t => {
  const { home, root, cli, server } = await setup(t);
  const broken = codex(home, root, "broken");
  fs.appendFileSync(broken, '{"private-broken-text":');
  const mixed = codex(home, root, "mixed");
  fs.appendFileSync(mixed, JSON.stringify({ type: "session_meta", payload: { cwd: home } }) + "\n");
  const result = await cli("--all", "--yes");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Malformed JSONL/);
  assert.match(result.stderr, /different workspace/);
  assert.doesNotMatch(result.stderr, /private-broken-text/);
  assert.deepEqual(server.requests.map(r => r.path), ["/api/v3/me"]);
});

test("retry selected personal sessions using the latest failed task without touching turns or switches", { skip }, async t => {
  const { home, root, cli, server } = await setup(t);
  codex(home, root, "cx01");
  agy(home, root);
  claude(home, root, "cc01");
  assert.equal((await cli("--all", "--yes")).code, 0);
  const file = path.join(home, ".codex/plugins/data/everos-everos2/state/cx01.json");
  const before = fs.readFileSync(file, "utf8");
  for (const [id, s] of server.sessions) {
    s.extraction = { state: "waiting", pending: 2 };
    server.tasks.set(s.task_id, { id: s.task_id, op: "memory.extract", state: "dead" });
    if (id === "cx01") {
      server.tasks.get(s.task_id).next_task = "failed-again";
      server.tasks.set("failed-again", { id: "failed-again", op: "memory.extract", state: "dead" });
    }
  }
  server.requests.length = 0;
  const args = ["--retry-extraction", "--session", "cx01", "--session", "agy01"];
  assert.equal((await cli(...args, "--dry-run")).code, 0);
  assert.notEqual((await cli(...args)).code, 0);
  assert.equal(server.requests.length, 0);
  const run = await cli(...args, "--yes");
  assert.equal(run.code, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /Submitted 2/);
  assert.doesNotMatch(run.stdout, /private question|complete answer/);
  const writes = server.requests.filter(r => r.method === "POST");
  assert.equal(writes.length, 2);
  for (const r of writes) {
    assert.equal(r.path, "/api/v3/memories/add");
    const id = r.body.session_id;
    assert.ok(["cx01", "agy01"].includes(id));
    assert.deepEqual(r.body, { session_id: id, messages: [], end_of_session: false,
      retry_extraction_task_id: id === "cx01" ? "failed-again" : server.sessions.get(id).task_id });
  }
  assert.ok(!server.requests.some(r => r.path.includes("cc01")));
  assert.equal(fs.readFileSync(file, "utf8"), before);
  server.requests.length = 0;
  server.sessions.get("cc01").extraction.pending = 0;
  assert.equal((await cli("--retry-extraction", "--all", "--yes")).code, 0);
  assert.ok(!server.requests.some(r => r.method === "POST"));
  fs.writeFileSync(file, JSON.stringify({ upload: false }));
  server.requests.length = 0;
  assert.notEqual((await cli("--retry-extraction", "--session", "cx01", "--yes")).code, 0);
  assert.equal(server.requests.length, 0);
});

test("an old engine ignoring the new field must not look like a submitted retry", { skip }, async t => {
  const { home, root, cli, server } = await setup(t, { ignoreRetry: true });
  codex(home, root, "cx01");
  assert.equal((await cli("--all", "--yes")).code, 0);
  const s = server.sessions.get("cx01");
  s.extraction = { state: "waiting", pending: 2 };
  server.tasks.set(s.task_id, { id: s.task_id, op: "memory.extract", state: "dead" });
  const run = await cli("--retry-extraction", "--all", "--yes");
  assert.equal(run.code, 1);
  assert.match(run.stderr, /did not confirm/);
  // A downgrade may still serve the original job's stored successor link.
  server.tasks.get(s.task_id).next_task = "failed-again";
  server.tasks.set("failed-again", { id: "failed-again", op: "memory.extract", state: "dead" });
  const chained = await cli("--retry-extraction", "--all", "--yes");
  assert.equal(server.only("POST", "/api/v3/memories/add").at(-1).body.retry_extraction_task_id, "failed-again");
  assert.equal(chained.code, 1);
  assert.match(chained.stderr, /did not confirm/);
  assert.doesNotMatch(chained.stdout, /Submitted 1/);
});

test("retry follows done/dead next_task chains and skips open, terminal done, or cyclic chains", { skip }, async t => {
  const { home, root, cli, server } = await setup(t);
  codex(home, root, "cx01");
  agy(home, root);
  claude(home, root, "cc01");
  assert.equal((await cli("--all", "--yes")).code, 0);

  // cx01: root(done) -> mid(done) -> tail(dead)
  const cx = server.sessions.get("cx01");
  cx.extraction = { state: "waiting", pending: 2 };
  server.tasks.set(cx.task_id, { id: cx.task_id, op: "memory.extract", state: "done", next_task: "cx-mid" });
  server.tasks.set("cx-mid", { id: "cx-mid", op: "memory.extract", state: "done", next_task: "cx-tail" });
  server.tasks.set("cx-tail", { id: "cx-tail", op: "memory.extract", state: "dead" });

  // agy01: root(dead) -> mid(done) -> tail(dead)
  const agySess = server.sessions.get("agy01");
  agySess.extraction = { state: "waiting", pending: 2 };
  server.tasks.set(agySess.task_id, { id: agySess.task_id, op: "memory.extract", state: "dead", next_task: "agy-mid" });
  server.tasks.set("agy-mid", { id: "agy-mid", op: "memory.extract", state: "done", next_task: "agy-tail" });
  server.tasks.set("agy-tail", { id: "agy-tail", op: "memory.extract", state: "dead" });

  // cc01: done -> running (skip), then done -> done (skip), then cyclic done -> done -> root (skip)
  const cc = server.sessions.get("cc01");
  cc.extraction = { state: "waiting", pending: 2 };
  server.tasks.set(cc.task_id, { id: cc.task_id, op: "memory.extract", state: "done", next_task: "cc-run" });
  server.tasks.set("cc-run", { id: "cc-run", op: "memory.extract", state: "running" });

  server.requests.length = 0;
  const run = await cli("--retry-extraction", "--all", "--yes");
  assert.equal(run.code, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /Submitted 2/);
  const retried = server.requests.filter(r => r.method === "POST").map(r => r.body.retry_extraction_task_id).sort();
  assert.deepEqual(retried, ["agy-tail", "cx-tail"]);

  server.tasks.set(cc.task_id, { id: cc.task_id, op: "memory.extract", state: "done", next_task: "cc-done" });
  server.tasks.set("cc-done", { id: "cc-done", op: "memory.extract", state: "done" });
  server.requests.length = 0;
  const termDone = await cli("--retry-extraction", "--session", "cc01", "--yes");
  assert.equal(termDone.code, 0);
  assert.match(termDone.stdout, /SKIP no failed end to retry/);
  assert.equal(server.requests.filter(r => r.method === "POST").length, 0);

  server.tasks.set(cc.task_id, { id: cc.task_id, op: "memory.extract", state: "done", next_task: "cc-loop" });
  server.tasks.set("cc-loop", { id: "cc-loop", op: "memory.extract", state: "done", next_task: cc.task_id });
  const cyclic = await cli("--retry-extraction", "--session", "cc01", "--yes");
  assert.equal(cyclic.code, 0);
  assert.match(cyclic.stdout, /SKIP invalid task chain/);
  assert.equal(server.requests.filter(r => r.method === "POST").length, 0);
});
