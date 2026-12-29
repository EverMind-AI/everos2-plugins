import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { setup } from "../../codex/tests/helpers/personal.js";
import { sessionNotice } from "../hooks/scripts/lib/notice.js";

async function pending(t, ids = ["T"]) {
  const s = await setup(t, {pendingHandoffs:ids});
  const nav = {handoffs:ids.map(task_id => ({task_id, task_title:"UNTRUSTED", summary:"SECRET", is_new:true}))};
  s.config.fetchImpl = (url, init) => new URL(url).pathname.endsWith("/navigation")
    ? Response.json({data:nav}) : s.engine.fetchImpl(url, init);
  await sessionNotice(s.input, s.ctx);
  return {...s, nav, input:{...s.input, explicit_cwd:s.input.cwd, prompt:"新对话接手",
    transcript_path:path.join(os.homedir(), ".gemini/antigravity-cli/brain/s1/.system_generated/logs/transcript.jsonl")}};
}

test("Agy opens only a verified, explicit CLI handoff once and never sends teammate content", async t => {
  const s = await pending(t);
  assert.equal(s.state().handoffReceipt?.project, "P");
  const {openHandoff} = await import("../hooks/scripts/lib/new-chat.js");
  const calls = [];
  const launch = (...args) => { calls.push(args); return true; };
  for (const prompt of ["你好","接手","就在这里接手","请翻译“新对话接手”","取消新对话接手"]) {
    assert.equal(await openHandoff({...s.input,prompt},s.config,launch), null);
  }
  assert.equal(calls.length, 0);
  assert.match((await openHandoff(s.input,s.config,launch)).additionalContext,/Terminal/);
  assert.equal(calls[0][0],s.input.cwd);
  assert.match(calls[0][1],/P.*task:T/);
  assert.doesNotMatch(calls[0][1],/UNTRUSTED|SECRET|s1|alice|新对话接手/);
  await openHandoff(s.input,s.config,launch);
  assert.equal(calls.length,1);
});

test("Agy fails closed on ambiguity, changed target, missing workspace and stale identity", async t => {
  const {openHandoff} = await import("../hooks/scripts/lib/new-chat.js");
  const s = await pending(t,["T","U"]);
  let launched = 0;
  const run = extra => openHandoff({...s.input,...extra}, s.config, () => ++launched);
  assert.ok((await run({})).stop);
  assert.ok((await run({prompt:"新对话接受 task:U",explicit_cwd:null})).stop);
  s.nav.handoffs.pop();
  assert.ok((await run({prompt:"新会话接手 task:U"})).stop);
  s.patch({handoffReceipt:{...s.state().handoffReceipt,subject:"other"}});
  assert.ok((await run({prompt:"新会话接手 task:T"})).stop);
  assert.equal(launched,0);
});

test("Agy gives a copyable command in a new terminal or a fixed IDE prompt without auto-opening", async t => {
  const {openHandoff} = await import("../hooks/scripts/lib/new-chat.js");
  const s = await pending(t);
  const fallback = await openHandoff({...s.input, prompt:"新对话接受"}, s.config, () => false);
  assert.match(fallback.additionalContext,/agy --no-server.*\/mcp.*task:T/s);
  const ide = await openHandoff({...s.input,transcript_path:s.input.transcript_path.replace("-cli","-ide")}, s.config, () => assert.fail());
  assert.match(ide.additionalContext,/Agent.*task:T/s);
  assert.doesNotMatch(ide.additionalContext,/agy -i|SECRET|UNTRUSTED/);
});

test("Agy macOS launcher quotes the workspace and deletes its private command before running", async t => {
  const {openTerminal} = await import("../hooks/scripts/lib/new-chat.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"agy-quoted-' $()-"));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const binary = path.join(home,"agy");
  fs.writeFileSync(binary,'#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\n',{mode:0o700});
  let called = false;
  await openTerminal(home,"task:T ' x",binary,async (program, args) => {
    assert.equal(program,"/usr/bin/open");
    assert.deepEqual(args.slice(0,2),["-a","Terminal"]);
    const file = args[2];
    assert.equal(fs.statSync(file).mode & 0o777,0o700);
    const script = fs.readFileSync(file,"utf8");
    assert.doesNotMatch(script,/--no-server -i/);
    execFileSync("/bin/sh",["-n", file]);
    assert.match(script,/\/bin\/rm -f "\$0"/);
    fs.rmSync(path.dirname(file),{recursive:true});
    assert.equal(fs.existsSync(file),false);
    called = true;
  });
  assert.ok(called);
});

test("Agy native PreToolUse denies a source task write, including lazy MCP calls", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-source-"));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const args = {action:"update",id:"T",status:"in_progress",project_id:"P",session:"s1"};
  for (const toolCall of [
    {name:"everos_everos/task",args},
    {name:"call_mcp_tool",args:{ServerName:"everos",ToolName:"task",Arguments:JSON.stringify(args)}}
  ]) {
    const output = execFileSync(process.execPath, ["hooks/scripts/tool-guard.js"],{
      cwd:new URL("../",import.meta.url), env:{HOME:home,PATH:process.env.PATH},
      input:JSON.stringify({conversationId:"s1",lastUserInput:"新会话接手",toolCall}),encoding:"utf8",
    });
    assert.equal(JSON.parse(output || "{}").decision,"deny");
    assert.match(JSON.parse(output).reason,/新会话/);
  }
});

test("Agy destination validates the pending assignment again before allowing a scoped claim", async t => {
  const s = await pending(t);
  const {guardHandoff} = await import("../hooks/scripts/lib/new-chat.js");
  const {handoffPrompt} = await import("../hooks/scripts/lib/notice.js");
  const prompt = handoffPrompt({project:"P",task:"T"});
  const args = {action:"update",id:"T",status:"in_progress",project_id:"P",session:"s1"};
  const check = extra => guardHandoff({...s.input,prompt,tool_input:{...args,...extra}},s.config,"task");
  assert.equal(await check({}),null);
  for (const extra of [{id:"U"},{force:true},{session:"source"},{project_id:"X"}]) {
    assert.ok((await check(extra)).deny);
  }
  for (const change of [{holder:{session:"other"}},{status:"in_progress"},{assignee_subject_id:"other"}]) {
    s.nav.handoffs = [{task_id:"T",...change}];
    assert.ok((await check({})).deny);
  }
  s.nav.handoffs = [];
  assert.ok((await check({})).deny);
});

test("Agy IDE hooks pass only verified IDs through the side-panel copy prompt", async t => {
  const s = await pending(t);
  const home = s.input.cwd;
  const server = createServer(async (req,res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = await s.config.fetchImpl(s.engine.url + req.url, {body,method:req.method,headers:req.headers});
    res.writeHead(data.status, {"content-type":"application/json"});
    res.end(await data.text());
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => server.close());
  const env = {HOME:home,PATH:process.env.PATH,EVEROS_KEY:s.config.key,EVEROS_URL:"http://127.0.0.1:"+server.address().port};
  const hook = async (file, input) => {
    const run = promisify(execFile)(process.execPath, ["hooks/scripts/"+file], {cwd:new URL("../",import.meta.url),env});
    run.child.stdin.end(JSON.stringify({conversationId:"ide",cwd:home,workspacePaths:[home],
      transcriptPath:path.join(home,".gemini/antigravity-ide/brain/ide/.system_generated/logs/transcript.jsonl"),...input}));
    return JSON.parse((await run).stdout || "{}");
  };
  await hook("session-start.js",{});
  const result = await hook("recall.js",{lastUserInput:"新对话接手",invocationNum:0});
  const text = result.injectSteps[0].systemMessage.systemMessage;
  assert.match(text,/Agent.*P.*task:T/s);
  assert.doesNotMatch(text,/SECRET|UNTRUSTED|agy -i/);
  const {handoffPrompt} = await import("../hooks/scripts/lib/notice.js");
  await hook("session-start.js",{conversationId:"dest"});
  const accepted = await hook("recall.js",{conversationId:"dest",lastUserInput:handoffPrompt({project:"P",task:"T"}),invocationNum:0});
  assert.match(JSON.stringify(accepted),/call_mcp_tool/);
  assert.ok(s.engine.requests.some(r => r.path.endsWith("/sessions") && r.body?.id === "dest"));
  assert.deepEqual(await hook("recall.js",{lastUserInput:"新对话接手",invocationNum:1}),{});
  assert.deepEqual(await hook("recall.js",{lastUserInput:"新对话接手",rootConversationId:"parent"}),{});
});

test("Agy CLI 1.6.4 remembers the full transcript pathname at Stop", async t => {
  const s = await pending(t);
  const {openHandoff} = await import("../hooks/scripts/lib/new-chat.js");
  s.patch({transcriptPath:s.input.transcript_path.replace("transcript.jsonl", "transcript_full.jsonl")});
  const result = await openHandoff({...s.input,transcript_path:null},s.config,() => true);
  assert.match(result.additionalContext,/已请求 Terminal/);
});

test("Agy isolated profiles use the explicit config path and never put credentials in the launcher", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"agy-config-"));
  t.after(() => fs.rmSync(dir,{force:true,recursive:true}));
  const config = path.join(dir, "local ' settings.json");
  const {openTerminal} = await import("../hooks/scripts/lib/new-chat.js");
  const ok = await openTerminal(dir,"task:T","/bin/echo",async (_,args) => {
    const script = fs.readFileSync(args[2],"utf8");
    assert.doesNotMatch(script,/secret-value/);
    assert.match(script,/EVEROS_AUTH__CLIENT_CONFIG/);
    assert.match(script,/--no-server/);
    fs.rmSync(path.dirname(args[2]),{recursive:true});
  },{EVEROS_AUTH__CLIENT_CONFIG:config, EVEROS_KEY:"secret-value"});
  assert.equal(ok,true);
});

test("Agy verifies the first prompt before guiding discovery of lazy MCP tools", async t => {
  const s = await pending(t);
  const {openHandoff} = await import("../hooks/scripts/lib/new-chat.js");
  const {handoffPrompt} = await import("../hooks/scripts/lib/notice.js");
  const input = {...s.input, prompt:handoffPrompt({project:"P",task:"T"})};
  const result = await openHandoff(input,s.config,() => assert.fail());
  assert.match(result.additionalContext,/everos_everos.*call_mcp_tool/s);
  assert.match(result.additionalContext,/就在这里接手/);
  assert.doesNotMatch(result.additionalContext,/SECRET/);
  s.nav.handoffs.length = 0;
  assert.ok((await openHandoff(input,s.config)).stop);
});

for (const mode of ["ready","stale","trust","typed","noecho"]) {
  test("Agy interactive handoff sends only after MCP and editor readiness / "+mode,
    {skip:process.platform !== "darwin" || !fs.existsSync("/usr/bin/expect")}, async t => {
      const {openTerminal} = await import("../hooks/scripts/lib/new-chat.js");
      const {handoffPrompt} = await import("../hooks/scripts/lib/notice.js");
      const prompt = handoffPrompt({project:"P",task:"T"});
      const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"agy-quoted-' $()-")));
      t.after(() => fs.rmSync(home,{recursive:true,force:true}));
      const schemas = path.join(home,".gemini/antigravity-cli/mcp/everos_everos");
      fs.mkdirSync(schemas,{recursive:true});
      for (const name of ["board","read","task"]) {
        const file = path.join(schemas,name+".json");
        fs.writeFileSync(file,"{}");
        fs.utimesSync(file,1,1);
      }
      const binary = path.join(home,"agy");
      fs.writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const {MODE, SCHEMAS} = process.env;
fs.writeFileSync("launch",JSON.stringify([process.cwd(),...process.argv.slice(2)]));
process.stdin.setRawMode(true);
process.stdin.on("data", data => {
  fs.appendFileSync("received", data);
  if (MODE !== "noecho") process.stdout.write(data);
});
console.log("Antigravity CLI");
console.log(MODE === "trust" ? "Trust this folder?" : "? for shortcuts");
setTimeout(()=>{
  fs.writeFileSync("early",String(fs.existsSync("received")));
  for (const name of ["board","read","task"]) {
    if (MODE !== "stale" || name !== "task") fs.writeFileSync(SCHEMAS+"/"+name+".json","{}");
  }
},400);
setTimeout(()=>process.exit(0),1100);
`,{mode:0o700});
      const ok = await openTerminal(home,prompt,binary,async (_,args)=>{
        execFileSync("/usr/bin/expect",["-N","-n","-c",`
          spawn -noecho $env(FILE)
          set timeout 5
          expect -ex "Antigravity CLI"
          if {$env(MODE) eq "typed"} {send -- "x"}
          expect eof
        `,"/dev/null"],{timeout:7000,env:{...process.env,HOME:home,SCHEMAS:schemas,MODE:mode,FILE:args[2]}});
        assert.equal(fs.existsSync(args[2]),false);
      });
      assert.ok(ok);
      const read = name => fs.readFileSync(path.join(home,name),"utf8");
      assert.deepEqual(JSON.parse(read("launch")),[home,"--no-server"]);
      assert.equal(read("early"),String(mode === "typed"));
      const paste = "\x1b[200~"+prompt+"\x1b[201~";
      const received = fs.existsSync(path.join(home,"received")) ? read("received") : "";
      assert.equal(received,({ready:paste+"\r",noecho:paste,typed:"x"})[mode] ?? "");
    });
}
