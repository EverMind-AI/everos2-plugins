import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { KEY } from "../claude-code/tests/helpers/fake-engine.js";
import { createFakeImportEngine } from "./helpers/import-engine.mjs";
import { hash, localTasks, taskContext } from "../core/history/import/tasks.mjs";

async function fixture(t, options = {}, host = "codex") {
  const worker = fileURLToPath(new URL(`../${host}/skills/import-history/scripts/history.mjs`, import.meta.url));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "personal-import-")));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const engine = await createFakeImportEngine(t, options);
  const env = { HOME:home, PATH:process.env.PATH, CODEX_HOME:path.join(home,".codex"),
    EVEROS_AUTH__CLIENT_CONFIG:path.join(home, "client.json") };
  const connect = subject => fs.writeFileSync(env.EVEROS_AUTH__CLIENT_CONFIG,
    JSON.stringify({url:engine.url, key:KEY, subject}));
  connect("alice");
  const ctx = taskContext(host, env);
  function write(id, text = "Continue the monthly report", cwd = home) {
    const logs = path.join(env.CODEX_HOME,"sessions");
    fs.mkdirSync(logs,{recursive:true});
    const file = path.join(logs,"rollout-"+id+".jsonl");
    const timestamp = new Date(Date.now()-40*86400000).toISOString();
    const rows = [{type:"session_meta", payload:{id,cwd,timestamp}},
      {type:"response_item",timestamp,payload:{type:"message",role:"user",content:[{type:"input_text",text}]}},
      {type:"response_item",timestamp,payload:{type:"message",role:"assistant",content:[{type:"output_text",text:"Done."}]}}];
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n")+"\n");
    fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
  }
  const first = async () => {
    const child = fork(worker, ["--first-personal"], {env, cwd:home, execArgv:[]});
    const ended = once(child, "exit");
    const message = once(child, "message");
    child.send({host:ctx.host, fingerprint:ctx.fingerprint, origin:hash("origin")});
    const [code] = await ended;
    assert.equal(code,0);
    return (await message)[0];
  };
  const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,
    [worker,...args,"--host",host], {env, cwd:home})).stdout);
  const drain = async () => {
    for (let i=0; i<250; i++) {
      const tasks = localTasks(ctx);
      if (!fs.existsSync(path.join(ctx.dir, "worker.lock")) &&
          tasks.every(({task}) => ["uploaded","interrupted"].includes(task.state))) return;
      await new Promise(resolve => setTimeout(resolve,20));
    }
    assert.fail("Uploader did not settle");
  };
  return { engine, write, first, connect, home, cli, drain, tasks: () => localTasks(ctx).map(x => x.task) };
}

test("no eligible personal conversations means no batch or writes", async t => {
  const f = await fixture(t);
  f.write("origin");
  f.write("secret","My password is not to be shared.");
  assert.equal((await f.first()).source_status,"empty");
  assert.equal(f.engine.reports.length,0);
  assert.equal(f.engine.sessions.size,0);
  assert.deepEqual(f.tasks(),[]);
});

test("failed registration keeps the exact selection and retries without ordinary uploads", async t => {
  let reject = true;
  const f = await fixture(t, { rejectRegister: () => reject });
  f.write("one");
  assert.equal((await f.first()).source_status,"ready");
  assert.equal(f.engine.sessions.size,0);
  const [task] = f.tasks();
  assert.equal(task.state,"interrupted");
  assert.ok(!task.batch_id);
  assert.doesNotMatch(JSON.stringify(task),/monthly report|Done\./);
  const info = await f.cli("status");
  assert.equal(info.pending_registration[0].request_id,task.request_id);
  f.write("later");
  reject = false;
  await f.cli("resume","--id",task.request_id);
  await f.drain();
  assert.deepEqual(f.engine.reports[0],f.engine.reports[1]);
  assert.deepEqual([...f.engine.sessions.keys()],["one"]);
  assert.equal(f.tasks()[0].state,"uploaded");
});

test("a lost confirm reply resumes the same batch with the same report, once per message", async t => {
  let reject = true;
  const f = await fixture(t, {rejectImport: (_,body) => body?.action === "confirm" && reject});
  f.write("one");
  await f.first();
  const [task] = f.tasks();
  assert.equal(task.state,"interrupted");
  assert.equal(task.pending_report.action,"confirm");
  reject = false;
  await f.cli("resume","--id",task.batch_id);
  await f.drain();
  assert.equal(f.engine.imports.size,1);
  assert.equal(f.tasks()[0].error, undefined);
  assert.deepEqual(f.engine.reports.filter(r => r.action==="confirm").slice(0,2),
    [task.pending_report,task.pending_report]);
  assert.equal(f.engine.sessions.get("one").turns.length,2);
  assert.equal(f.engine.imports.get(task.batch_id).sessions[0].upload_state,"uploaded");
});

test("scope changes before delivery never fall through to another personal or project session", async t => {
  for (const change of ["account", "directory", "transcript"]) await t.test(change, async t => {
    const anchors = {};
    const f = await fixture(t, {anchors, rejectImport: (_, body) => {
      if (body?.action !== "claim") return false;
      if (change === "account") f.connect("another");
      if (change === "directory") anchors["path="+f.home] = "project";
      if (change === "transcript") f.write("one","Changed transcript");
      return false;
    }});
    f.write("one");
    await f.first();
    assert.equal(f.engine.sessions.size,0);
    assert.ok(!f.engine.reports.some(r=>r.action==="seal"));
  });
});

test("one grant freezes 1,001 eligible sessions into two non-overlapping batches", async t => {
  // Stop at the registration boundary. No upload work is needed for this test.
  const f = await fixture(t, {rejectRegister: () => true});
  for (let i = 0; i < 1001; i++) f.write("part-"+i);
  await f.first();
  const batches = f.engine.reports;
  assert.deepEqual(batches.map(b=>b.sessions.length).sort((a,b)=>a-b),[1,1000]);
  assert.equal(new Set(batches.map(b=>b.request_id)).size,2);
  assert.equal(new Set(batches.flatMap(b=>b.sessions.map(s=>s.session_id))).size,1001);
  assert.equal(f.engine.sessions.size,0);
});

test("the Claude Code worker imports its own personal history only", async t => {
  const f = await fixture(t, {}, "claude-code");
  f.write("other-host");
  const dir = path.join(f.home, ".claude","projects","example");
  fs.mkdirSync(dir,{recursive:true});
  const file = path.join(dir,"owned.jsonl");
  const timestamp = new Date(Date.now()-60_000).toISOString();
  const rows = ["user","assistant"].map(type => ({
    type, timestamp, cwd:f.home, sessionId:"owned", uuid:type, promptSource:"typed",
    message:{role:type,content:type === "user" ? "Continue the report" : "Done."}
  }));
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n")+"\n");
  fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
  assert.equal((await f.first()).source_status, "ready");
  assert.deepEqual([...f.engine.sessions.keys()],["owned"]);
  assert.equal(f.engine.reports.at(-1).action, "seal");
});
