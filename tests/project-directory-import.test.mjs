import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importProject } from "../core/history/import/project-import.mjs";
import { taskContext } from "../core/history/import/tasks.mjs";
import { rememberImport } from "../core/memory/project-summary.js";
import { importMarker, writeState } from "#everos/session-store";
import { runWorkspaceTool } from "../codex/hooks/scripts/lib/workspace.js";

const prompt =
  "https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md\nimport-history\nEverOS-Project-Import: batch";
const day = 86400000;

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "directory-import-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const at = (name) => path.join(home, name);
  const codex = at("codex");
  const env = {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codex,
    CODEX_THREAD_ID: "origin",
    EVEROS_KEY: "fixture-user",
    EVEROS_URL: "http://127.0.0.1:8901",
    EVEROS_PLUGIN_LANG: "zh",
    EVEROS_PLUGIN_MEMORY: "agent_memory",
    EVEROS_HISTORY_SOURCES: at("roots.json"),
    PLUGIN_DATA: at("codex/plugins/data/everos-everos2"),
  };
  fs.mkdirSync(at("codex/sessions"), { recursive: true });
  fs.writeFileSync(env.EVEROS_HISTORY_SOURCES, JSON.stringify({ codex }));
  const ctx = taskContext("codex", env);
  const { config } = ctx;
  writeState(config.dataDir, "origin", { upload: true });
  const dir = at("Product notes");
  const now = Date.now();
  const window = { id: "batch", project_id: "P", days: 5, start: now - 5 * day, end: now, state: "scanning" };
  const project = {
    id: "P",
    name: "Spring",
    access: "member",
    anchors: [
      { kind: "path", value: at("Product notes 2") },
      { kind: "git_remote", value: "example.org/team/code" },
    ],
  };
  const other = {
    id: "Q",
    name: "Other",
    access: "member",
    anchors: [{ kind: "path", value: at("Product notes/private") }],
  };
  const me = { subject: { id: "alex" }, space_id: "lab", projects: [project, other] };
  const requests = [];
  const check = { pause: false };
  config.fetchImpl = async (url, init) => {
    const route = new URL(url).pathname.split("/api/v3")[1];
    const body = init.body && JSON.parse(init.body);
    requests.push({ route, body });
    const data = {
      "/me": me,
      "/projects/P": project,
      "/me/recording-check": check,
      "/project-imports/batch/open": window,
      "/project-imports": { state: "uploading" },
      "/project-imports/batch/sources": { missing: [] },
      "/project-imports/batch/seal": { state: "processing" },
    }[route];
    assert.ok(data, route);
    return Response.json({ data }, { headers: { "x-everos-space-id": "lab" } });
  };
  t.mock.method(globalThis, "fetch", config.fetchImpl);
  const history = (id, name) => {
    const cwd = at(name);
    fs.mkdirSync(cwd, { recursive: true });
    const stamp = new Date(now - 30 * day).toISOString();
    const meta = { type: "session_meta", payload: { id, cwd, timestamp: stamp } };
    const row = {
      type: "response_item",
      timestamp: stamp,
      payload: {
        id: "m-" + id,
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "User note for " + id }],
      },
    };
    const file = at("codex/sessions/rollout-" + id + ".jsonl");
    fs.writeFileSync(file, [meta, row].map((r) => JSON.stringify(r)).join("\n") + "\n");
    fs.utimesSync(file, (now - day) / 1000, (now - day) / 1000);
  };
  history("root", "Product notes");
  history("child", "Product notes/sub");
  history("nested", "Product notes/code");
  history("foreign", "Product notes/private");
  history("sibling", "Product notes 2");
  const git = (...args) => execFileSync("git", ["-C", at("Product notes/code"), ...args]);
  git("init", "-q");
  git("remote", "add", "origin", "https://example.org/team/code.git");
  fs.mkdirSync(at("empty"));
  const remember = (suffix = "", cwd = dir) =>
    rememberImport(config, "codex", { primary: true, id: "origin", cwd, prompt: prompt + suffix });
  const submit = (workspace, ask = async () => 0) =>
    importProject(ctx, "batch", { workspace, ask, launch: () => {} });
  const upload = () => importProject(ctx, "batch", { background: true });
  const ids = () =>
    requests
      .find((r) => r.route.endsWith("/sources"))
      ?.body.sources.map((r) => r.session_id)
      .sort();
  const link = async (args, ask) => {
    const options = { config, env, cwd: dir, sessionId: "origin", ask };
    const run = async (params) =>
      JSON.parse((await runWorkspaceTool("everos_project_init", params, options)).text);
    const plan = await run(args);
    assert.ok(plan.confirm);
    assert.equal(fs.existsSync(config.linkDir), false);
    return (await run({ ...args, confirm: plan.confirm })).status;
  };
  return { ctx, dir, at, requests, remember, submit, upload, ids, link, check, other, project };
}

test("an appended directory instruction cannot silently fall back to every project location", async (t) => {
  const f = setup(t);
  assert.ok(!f.remember("\nEverOS-Project-Import: different"));
  assert.ok(f.remember("\n只导入当前工作目录的对话"));
  await assert.rejects(f.submit(), /workspace|folder/i);
  assert.ok(!JSON.stringify(importMarker(f.ctx.config, "codex", "batch")).includes("只导入"));
  const result = await f.submit(".", async (q) => {
    assert.ok(q.question.includes(f.dir));
    assert.match(q.question, /Spring/);
    assert.match(q.question, /2 段对话，共 2 条消息/);
    return 0;
  });
  assert.equal(result.state, "queued");
  assert.deepEqual(result.link_offer, { action: "link_local", project_id: "P", cwd: f.dir });
  assert.equal((await f.upload()).state, "processing");
  assert.deepEqual(f.ids(), ["child", "root"]);
  assert.ok(!JSON.stringify(f.requests).includes(f.dir));
  assert.ok(!fs.existsSync(f.ctx.config.linkDir));
});

for (const choice of [0, 1])
  test("independent folder approval before background upload, choice " + choice, async (t) => {
    const f = setup(t);
    f.remember();
    const cancelled = await f.submit(f.dir, async () => 1);
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.link_offer, undefined);
    assert.ok(!fs.existsSync(f.ctx.config.linkDir));
    const queued = await f.submit(f.dir);
    assert.deepEqual(Object.keys(queued).sort(), ["link_offer", "state"]);
    assert.ok(queued.link_offer);
    const status = await f.link(queued.link_offer, async (q) => {
      assert.ok(q.question.includes(f.dir));
      assert.match(q.question, /新对话|new chats/);
      return choice;
    });
    assert.equal(status, choice ? "cancelled" : "linked");
    assert.equal(fs.existsSync(f.ctx.config.linkDir), !choice);
    assert.equal((await f.upload()).state, "processing");
    assert.deepEqual(f.ids(), ["child", "root"]);
  });

test("a linked folder narrows the import and never prompts for another link", async (t) => {
  const f = setup(t);
  await f.link({ action: "link_local", project_id: "P", cwd: f.dir }, async () => 0);
  assert.ok(!f.requests.some((r) => r.route.includes("project-imports")));
  f.remember();
  const result = await f.submit(f.dir);
  assert.equal(result.link_offer, undefined);
  assert.equal((await f.upload()).state, "processing");
  assert.deepEqual(f.ids(), ["child", "root"]);
});

test("no directory keeps automatic project-wide discovery", async (t) => {
  const f = setup(t);
  f.remember();
  const result = await f.submit();
  assert.equal(result.link_offer, undefined);
  assert.equal((await f.upload()).state, "processing");
  assert.deepEqual(f.ids(), ["nested", "sibling"]);
});

test("bad, empty or conflicting selections never widen to automatic matching", async (t) => {
  const f = setup(t);
  f.remember();
  const fail = async () => assert.fail("unexpected confirmation");
  for (const dir of ["", "relative", f.at("gone"), f.at("Product notes/private"), path.parse(f.dir).root]) {
    await assert.rejects(f.submit(dir, fail), /workspace|folder|directory/i);
  }
  assert.equal((await f.submit(f.at("empty"), fail)).state, "empty");
  assert.equal(f.ids(), undefined);
});

for (const change of ["conflict", "replaced", "disabled"])
  test("recheck before upload: " + change, async (t) => {
    const f = setup(t);
    f.remember();
    assert.equal((await f.submit(f.dir)).state, "queued");
    if (change === "conflict") f.other.anchors.push({ kind: "path", value: f.dir });
    if (change === "replaced") {
      fs.renameSync(f.dir, f.at("original"));
      fs.mkdirSync(f.at("Product notes/sub"), { recursive: true });
    }
    if (change === "disabled") f.check.pause = true;
    assert.equal((await f.upload()).state, "failed");
    assert.equal(f.ids(), undefined);
    assert.ok(!f.requests.some((r) => r.route === "/project-imports"));
  });

test("read only session headers for unselected or conflicting checkouts", async (t) => {
  const f = setup(t);
  f.remember();
  const decoded = new Set();
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", function (text, ...args) {
    const row = parse(text, ...args);
    if (row?.type === "response_item") decoded.add(row.payload.id);
    return row;
  });
  const job = await f.submit(f.dir);
  assert.equal(job.state, "queued");
  assert.deepEqual([...decoded].sort(), ["m-child", "m-root"]);
});

test("the user can select just the nested repository itself", async (t) => {
  const f = setup(t);
  f.remember();
  const job = await f.submit(f.at("Product notes/code"));
  assert.equal(job.state, "queued");
  assert.equal(job.link_offer, undefined);
  assert.equal((await f.upload()).state, "processing");
  assert.deepEqual(f.ids(), ["nested"]);
});

test("no current directory never defaults to the process or plugin directory", async (t) => {
  const f = setup(t);
  f.remember("\nOnly this folder", null);
  await assert.rejects(f.submit("."), /workspace/);
  assert.deepEqual(f.requests, []);
});

test("a lost link approval cannot block a previously confirmed import", async (t) => {
  const f = setup(t);
  f.remember();
  const job = await f.submit(f.dir);
  assert.notEqual(await f.link(job.link_offer, async () => "timed_out"), "linked");
  assert.ok(!fs.existsSync(f.ctx.config.linkDir));
  assert.equal((await f.upload()).state, "processing");
  assert.deepEqual(f.ids(), ["child", "root"]);
});

test("a session crossing into an excluded checkout cannot abort or join the valid batch", async (t) => {
  const f = setup(t);
  f.remember("\nOnly this folder");
  const file = f.at("codex/sessions/rollout-child.jsonl");
  const moved = { type: "turn_context", payload: { cwd: f.at("Product notes/code") } };
  fs.appendFileSync(file, JSON.stringify(moved) + "\n");
  const when = new Date(Date.now() - day);
  fs.utimesSync(file, when, when);
  const result = await f.submit(".");
  assert.equal(result.messages, undefined);
  assert.equal((await f.upload()).state, "processing");
  assert.deepEqual(f.ids(), ["root"]);
});
