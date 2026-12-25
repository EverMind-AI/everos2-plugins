import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "../codex/tests/helpers/personal.js";
import { sessionNotice } from "../codex/hooks/scripts/lib/notice.js";
import { connectionKey } from "../codex/hooks/scripts/lib/state.js";
import { historyOwner } from "../codex/hooks/scripts/lib/history-owner.js";

const hash = value => createHash("sha256").update(value).digest("hex");

test("project start offers the original import once, never reads transcripts or resumes", async t => {
  const s = await setup(t);
  const owner = historyOwner(s.config.url, {subject:{id:"alice"}});
  const dir = path.join(s.config.dataDir,"history-imports",hash(connectionKey(s.config)));
  fs.mkdirSync(path.join(dir,"tasks"),{recursive:true});
  fs.writeFileSync(path.join(dir,"tasks","req.json"),"do not open this manifest");
  const pointer = (project,host="codex") => {
    const folder = path.join(dir,"reminders",hash(JSON.stringify([owner,host,project])));
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,"req.json"), JSON.stringify({id:"batch"}));
  };
  const batch = {id:"batch",request_id:"req",state:"failed",resume_available:false,
    sessions:[{destination:"project", project_id:"P"}],upload:{completed:0,total:1},
    workspace_name:"untrusted title",extraction:{completed:0,total:0}};
  const calls = [];
  s.config.fetchImpl = (url, init) => {
    if (!url.includes("/imports")) return s.engine.fetchImpl(url,init);
    calls.push([init.method,new URL(url).pathname]);
    return Response.json({data:batch});
  };
  const open = async () => sessionNotice(s.input,s.ctx);
  pointer("Q");
  pointer("P","claude");
  await open();
  assert.equal(calls.length,0);
  pointer("P");
  assert.doesNotMatch((await open()).context,/batch_id/);
  assert.equal(calls.length,1);
  batch.resume_available=true;
  batch.sessions[0].project_id="Q";
  assert.doesNotMatch((await open()).context,/batch_id/);
  batch.sessions[0].project_id="P";
  const both = await Promise.all([open(),open()]);
  const notices = both.filter(x => x.context.includes("batch_id"));
  assert.equal(notices.length,1);
  assert.match(notices[0].context,/batch_id=batch.*only on explicit request/);
  assert.doesNotMatch(notices[0].context,/untrusted title/);
  assert.match(notices[0].message,/已上传 0\/1/);
  const count = calls.length;
  await open();
  assert.equal(calls.length,count);
  assert.ok(calls.every(([method,path])=>method==="GET" && path.endsWith("/imports/batch")));
});

test("only a writable project can check a reminder and unavailable status is retried", async t => {
  const scope = {outside_projects:true,project_modes:{P:"readonly"}};
  const s = await setup(t,{assistantScope:scope});
  const owner = historyOwner(s.config.url,{subject:{id:"alice"}});
  const dir = path.join(s.config.dataDir,"history-imports",hash(connectionKey(s.config)));
  const folder = path.join(dir,"reminders",hash(JSON.stringify([owner,"codex","P"])));
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,"req.json"),JSON.stringify({id:"batch"}));
  fs.mkdirSync(path.join(dir,"tasks"),{recursive:true});
  fs.writeFileSync(path.join(dir,"tasks","req.json"),"{}");
  let requests = 0;
  s.config.fetchImpl = (url,init) => {
    if (!url.includes("/imports")) return s.engine.fetchImpl(url,init);
    requests++;
    if (requests===1) return Response.json({error:{code:"unavailable"}},{status:503});
    return Response.json({data:{id:"batch",request_id:"req",state:"completed",
      sessions:[{project_id:"P",destination:"project"}],consolidation:{state:"submitted"}}});
  };
  const open = async id => sessionNotice({...s.input,session_id:id},s.ctx);
  await open("readonly");
  assert.equal(requests,0);
  scope.project_modes.P="collab";
  assert.doesNotMatch((await open("offline")).context,/batch_id/);
  assert.equal(requests,1);
  assert.doesNotMatch((await open("online")).context,/batch_id/);
  assert.equal(requests,2);
  await open("after");
  assert.equal(requests,2);
  assert.equal(fs.existsSync(path.join(folder,"req.json")),false);
  assert.ok(fs.existsSync(path.join(dir,"tasks","req.json")));
});
