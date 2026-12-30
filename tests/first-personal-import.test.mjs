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
import { personalImport } from "../core/history/import/personal.mjs";
import { hash, localTasks, taskContext, atomicJson, manifestPath } from "../core/history/import/tasks.mjs";

async function fixture(t, options = {}, host = "codex") {
  const worker = fileURLToPath(new URL(`../${host}/skills/import-history/scripts/history.mjs`, import.meta.url));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "personal-import-")));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const engine = await createFakeImportEngine(t, options);
  const env = { HOME:home, PATH:process.env.PATH, CODEX_HOME:path.join(home,".codex"),
    EVEROS_AUTH__CLIENT_CONFIG:path.join(home, "client.json") };
  const connect = subject => fs.writeFileSync(env.EVEROS_AUTH__CLIENT_CONFIG,
    JSON.stringify({url:engine.url, key:KEY, subject, space_id:options.spaceId}));
  connect("alice");
  const ctx = taskContext(host, env);
  assert.equal(ctx.sourceRoots.codex, env.CODEX_HOME, "Never scan outside the test profile");
  assert.ok(Object.values(ctx.sourceRoots).every(dir => dir.startsWith(home + path.sep)));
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
    return file;
  }
  // Observe access in both the installed plugin and any detached workers.
  const probe = path.join(home,"observe.cjs");
  const log = path.join(home,"reads");
  fs.writeFileSync(probe, `
    const fs = require("node:fs");
    for (const api of [fs, fs.promises]) {
      for (const name of ["opendir","readdir","readFile","open","createReadStream","stat","lstat"]) {
        for (const method of [name,name+"Sync"]) {
          const read = api[method];
          if (!read) continue;
          api[method] = function(file,...args) {
            if (String(file).startsWith(process.env.CODEX_HOME+"/sessions") ||
                String(file).startsWith(process.env.HOME+"/.claude/projects"))
              fs.appendFileSync(process.env.READ_LOG, method+"\\n");
            return read.call(this, file, ...args);
          };
        }
      }
    }
    require("node:module").syncBuiltinESMExports();
  `);
  env.NODE_OPTIONS = '--require "' + probe + '"';
  env.READ_LOG = log;
  const reads = () => fs.existsSync(log) ? fs.readFileSync(log,"utf8").trim().split("\n") : [];
  const first = async () => {
    const child = fork(worker, ["--first-personal"], {env, cwd:home, execArgv:[], silent:true});
    const ended = once(child, "exit");
    child.stderr?.resume();
    child.send({host:ctx.host, fingerprint:ctx.fingerprint, origin:hash("origin")});
    const [code] = await ended;
    return code;
  };
  const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,
    [worker,...args,"--host",host], {env, cwd:home})).stdout);
  return { engine, write, first, connect, home, cli, ctx, env, reads };
}

for (const step of ["join","continue"]) {
  test("verified Codex " + step + " ignores a saved legacy grant without reading or uploading history", async t => {
    const f = await fixture(t);
    f.write("past");
    const source = `
      import { loadConfig } from "./codex/hooks/scripts/lib/config.js";
      import { saveRecords } from "./codex/hooks/scripts/lib/application-api.js";
      import { digest, sessionOrigin } from "./codex/hooks/scripts/lib/pending-join.js";
      import { joinOutcome } from "./codex/hooks/scripts/lib/onboarding-outcome.js";
      import { runWorkspaceTool } from "./codex/hooks/scripts/lib/workspace.js";
      const config = loadConfig(process.env);
      const id = digest(JSON.stringify(["first-personal",config.assistant,config.url,null,"alice",config.key]));
      saveRecords(config, [
        {completed:id,introduced:false},
        {completed:digest(JSON.stringify(["origin",id,sessionOrigin("origin")])),introduced:true},
      ]);
      const options = {config, sessionId:"origin", cwd:process.env.HOME, signal:AbortSignal.timeout(10000)};
      const result = process.env.STEP === "join"
        ? await joinOutcome({ok:true,data:{status:"joined",subject_id:"alice"},message:"Connected"},options)
        : await runWorkspaceTool("everos_status",{purpose:"continue"},options);
      console.log(JSON.stringify({ok:result.ok, message:result.text || result.message}));
    `;
    const {stdout} = await promisify(execFile)(process.execPath, ["--input-type=module","-e",source],
      {cwd:fileURLToPath(new URL("../",import.meta.url)),env:{...f.env,STEP:step}});
    assert.equal(JSON.parse(stdout).ok,true);
    assert.ok(f.engine.requests.some(r=>r.path==="/api/v3/me"));
    assert.deepEqual({reads:f.reads(),imports:f.engine.imports.size,sessions:f.engine.sessions.size},
      {reads:[],imports:0,sessions:0});
    assert.ok(f.engine.requests.every(r=>r.method==="GET"));
    assert.doesNotMatch(stdout,/Continue the monthly report|excerpts/);
  });
}

for (const host of ["codex","claude-code"]) {
  test(host + " rejects the legacy IPC worker before discovery", async t => {
    const f = await fixture(t, {}, host);
    f.write("old");
    fs.mkdirSync(path.join(f.home,".claude","projects"), {recursive:true});
    const code = await f.first();
    assert.deepEqual(f.reads(),[]);
    assert.notEqual(code,0);
    assert.equal(f.engine.requests.length,0);
    assert.equal(f.engine.imports.size,0);
  });
}

test("another worker never registers or picks up obsolete personal batches", async t => {
  const f = await fixture(t);
  f.write("past");
  for (const state of ["registering","queued","uploading"]) {
    atomicJson(manifestPath(f.ctx,"tasks",state), {
      state, days:"all_personal", host:f.ctx.host, fingerprint:f.ctx.fingerprint,
      request_id:state, entries:[], batch_id:state==="registering" ? null : state,
    });
  }
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../codex/skills/import-history/scripts/history.mjs",import.meta.url)), "run","--host","codex"], {env:f.env,cwd:f.home});
  assert.deepEqual(f.reads(),[]);
  assert.equal(f.engine.requests.length,0);
  assert.deepEqual(localTasks(f.ctx).map(({task})=>task.state).sort(),["queued","registering","uploading"]);
});

const space = "solo";
function updated(f, dir, id, days = 1) {
  const cwd = path.join(f.home,dir);
  fs.mkdirSync(cwd,{recursive:true});
  const file = f.write(id, "Synthetic content of " + id, cwd);
  const when = new Date(Date.now()-days*86400000);
  fs.utimesSync(file,when,when);
  return file;
}

test("a requested import lists source folders locally once and cancellation leaves no batch", async t => {
  const f = await fixture(t, {spaceId:space});
  updated(f,"first","recent");
  updated(f,"second","also-recent",6);
  updated(f,"excluded","outside",8);
  const questions = [];
  const result = await personalImport(f.ctx, {space, ask: prompt => {
    questions.push(prompt.question);
    assert.equal(f.engine.reports.length,0);
    return 1;
  }});
  assert.equal(result.state,"cancelled");
  assert.equal(questions.length,1);
  assert.match(questions[0],/first/);
  assert.match(questions[0],/second/);
  assert.doesNotMatch(questions[0], /excluded|Synthetic/);
  assert.equal(f.engine.requests.every(r=>r.method==="GET"),true);
  assert.equal(f.engine.reports.length,0);
  assert.deepEqual(localTasks(f.ctx),[]);
});

test("whole conversations use file updates, exclude project folders, and upload only after approval", async t => {
  const f = await fixture(t,{spaceId:space, projects:[{id:"P",name:"Team",access:"member"}]});
  updated(f,"one","one");
  updated(f,"two","two",6);
  updated(f,"old","old",8);
  updated(f,"omit","omit");
  updated(f,"current","active");
  f.ctx.currentSession = "active";
  const project = path.join(f.home,"team");
  updated(f,"team","project");
  const { linkSnapshot } = await import("../core/project/local-links.js");
  const { localFolder, localLinks } = await import("../infra/git.js");
  const { owner } = linkSnapshot({server:f.engine.url,linkDir:f.ctx.config.linkDir},
    {subject:{id:"alice"},space_id:space});
  const link = {...localFolder(project),project:"P",git:false,children:true,origin:null};
  assert.ok(localLinks(f.ctx.config.linkDir,owner,{before:[],after:[link]}));
  const result = await personalImport(f.ctx,{space, exclude:[path.join(f.home,"omit")], ask: ({question})=>{
    assert.equal(f.engine.reports.length,0);
    assert.doesNotMatch(question,/\/(team|omit|old|current)\b/);
    return 0;
  }});
  assert.equal(result.state,"queued");
  const [created] = f.engine.reports;
  assert.equal(created.days,7);
  assert.deepEqual(created.sessions.map(x=>x.source_session_id).sort(),["one","two"]);
  assert.ok(created.sessions.every(x=>x.destination==="personal" && x.project_id===null));
  assert.doesNotMatch(JSON.stringify(created),/Synthetic|personal-import-/);
  const worker = fileURLToPath(new URL("../codex/skills/import-history/scripts/history.mjs",import.meta.url));
  await promisify(execFile)(process.execPath,[worker,"run","--host","codex"],{env:f.env,cwd:f.home});
  assert.deepEqual([...f.engine.sessions.keys()].sort(),["one","two"]);
  assert.match(JSON.stringify(f.engine.requests),/Synthetic content of two/);
  assert.equal(f.engine.reports.filter(r=>r.action==="seal").length,2);
});

test("scope mistakes, stale snapshots and changed accounts cannot authorize an upload", async t => {
  const f = await fixture(t,{spaceId:space});
  const file = updated(f,"requested","selected");
  updated(f,"other","other");
  updated(f,"requested","older",5);
  await assert.rejects(personalImport(f.ctx,{space:"other",ask:()=>0}),/Space/);
  const workspace = path.join(f.home,"requested");
  for (const change of [()=>fs.appendFileSync(file,"\n"),()=>f.connect("someone")]) {
    updated(f,"requested","selected");
    await assert.rejects(personalImport(f.ctx,{space,days:2,workspace,ask:({question})=>{
      assert.match(question,/requested/);
      assert.doesNotMatch(question,/\/other\b/);
      change();
      return 0;
    }}),/changed|connection|account/i);
    assert.equal(f.engine.reports.length,0);
  }
});

test("installed personal import refuses the wrong space before scanning and uses the same host", async t => {
  const f = await fixture(t,{spaceId:space});
  updated(f,"one","new");
  await assert.rejects(f.cli("personal-import","--space","other"),/Space/);
  assert.deepEqual(f.reads(),[]);
  const result = await f.cli("personal-import","--space",space,"--exclude",path.join(f.home,"one"));
  assert.equal(result.state,"empty");
  assert.ok(f.reads().includes("readdirSync"));
  assert.equal(f.engine.reports.length,0);
});

test("invalid personal ranges and approval flags stop before discovery", async t => {
  const f = await fixture(t, {spaceId:space});
  updated(f,"one","new");
  for (const extra of [["--days","0"],["--days","8"],["--approved"],["--days","1","--days","2"]]) {
    await assert.rejects(f.cli("personal-import","--space",space,...extra),/1 to 7 days/);
  }
  assert.deepEqual(f.reads(),[]);
  assert.equal(f.engine.reports.length,0);
});

test("a folder linked during confirmation is no longer eligible", async t => {
  const f = await fixture(t,{spaceId:space,projects:[{id:"P",name:"Team",access:"member"}]});
  updated(f,"work","session");
  const { linkSnapshot } = await import("../core/project/local-links.js");
  const { localFolder, localLinks } = await import("../infra/git.js");
  const dir = path.join(f.home,"work");
  const { owner } = linkSnapshot({server:f.engine.url,linkDir:f.ctx.config.linkDir},
    {subject:{id:"alice"},space_id:space});
  const link = {...localFolder(dir),project:"P",git:false,children:true,origin:null};
  await assert.rejects(personalImport(f.ctx,{space,ask:()=>{
    assert.ok(localLinks(f.ctx.config.linkDir,owner,{before:[],after:[link]}));
    return 0;
  }}),/folders changed/);
  assert.equal(f.engine.reports.length,0);
  assert.deepEqual(localTasks(f.ctx),[]);
});

test("Claude Code imports only its own confirmed, eligible chats from the requested directory", async t => {
  const f = await fixture(t,{spaceId:space},"claude-code");
  const workspace = path.join(f.home,"chosen");
  updated(f,"chosen","other-assistant");
  const dir = path.join(f.home,".claude","projects","sample");
  fs.mkdirSync(dir,{recursive:true});
  const timestamp = new Date(Date.now()-60_000).toISOString();
  for (const [id, cwd, text] of [
    ["mine",workspace,"Continue the quarterly report"],
    ["outside",f.home,"Continue the other report"],
    ["sensitive",workspace,"My password is not to be shared."],
  ]) {
    const file = path.join(dir,id+".jsonl");
    const rows = ["user","assistant"].map(type => ({
      type, timestamp, cwd, sessionId:id, uuid:type, promptSource:"typed",
      message:{role:type,content:type === "user" ? text : "Done."},
    }));
    fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
    fs.utimesSync(file,new Date(timestamp),new Date(timestamp));
  }
  let asked = 0;
  const result = await personalImport(f.ctx,{space,workspace,days:1,ask:({question})=>{
    assert.ok(question.includes(workspace));
    assert.equal(f.engine.imports.size,0);
    asked++;
    return 0;
  }});
  assert.equal(asked,1);
  assert.equal(result.state,"queued");
  assert.equal(f.engine.reports[0].days,1);
  assert.deepEqual(f.engine.reports[0].sessions.map(s=>s.source_session_id),["mine"]);
  const worker = fileURLToPath(new URL("../claude-code/skills/import-history/scripts/history.mjs",import.meta.url));
  await promisify(execFile)(process.execPath,[worker,"run","--host","claude-code"],{env:f.env,cwd:f.home});
  assert.deepEqual([...f.engine.sessions.keys()],["mine"]);
  assert.equal(f.engine.reports.at(-1).action,"seal");
});
