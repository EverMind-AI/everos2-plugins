import { get } from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../claude-code/hooks/scripts/lib/config.js";
import { connectionKey, updateState } from "../claude-code/hooks/scripts/lib/state.js";
import { firstUseReply } from "../claude-code/hooks/scripts/lib/onboarding-outcome.js";
import { runWorkspaceTool } from "../claude-code/hooks/scripts/lib/workspace.js";
import { joinParameters } from "../core/onboarding/onboarding-tools.js";
import { presentReview } from "../adapters/hosts/common/interaction.js";

test("the current chat chooses a browser without changing the invitation or granting consent", async () => {
  const args = {code:"connect"};
  assert.deepEqual(joinParameters({...args,browser:"system"}),joinParameters(args));
  assert.throws(() => joinParameters({...args,browser:"https://example.org"}));
  for (const browser of [undefined,"in_app","system"]) {
    const reviewUrl = "http://127.0.0.1:9000/plugins/join#pair=codex." + "c".repeat(64);
    const review = {ok:true, pending:true, reviewUrl, message:"Confirm"};
    let launches = 0;
    await presentReview(review, {}, browser, () => { launches++; return true; });
    assert.equal(launches,browser === "system" ? 1 : 0);
    assert.equal(review.data.browser_requested,launches === 1);
    assert.equal(review.data.submitted,false);
    assert.match(review.message,launches ? /Do not open another/ : /in-app browser/);
    assert.equal(review.message.includes(reviewUrl), browser !== "system");
    assert.ok(!JSON.stringify(review.data).includes(reviewUrl));
  }
});

test("an unavailable system browser leaves the original confirmation pending", async () => {
  const reviewUrl = "http://127.0.0.1:9000/plugins/join#pair=codex." + "c".repeat(64);
  const review = {ok:true, pending:true, reviewUrl, message:"Confirm"};
  await presentReview(review, {EVEROS_NO_BROWSER:"1"}, "system");
  assert.equal(review.data.browser_requested, false);
  assert.equal(review.data.submitted, false);
  assert.equal(review.data.status, "awaiting_confirmation");
  assert.match(review.message, /could not open/);
  assert.ok(!JSON.stringify(review.data).includes(reviewUrl));
});

test("first project reply preserves routing evidence without claiming a folder match", () => {
  for (const folder of ["unknown","no_links","not_linked","candidate","conflict","linked","local_link"]) {
    const setup = {conversation:"unassigned",folder,project_mode:"collab"};
    const reply = firstUseReply({welcome:{project_name:"Demo"},setup,memory_readiness:"unverified"},"",true);
    assert.deepEqual(reply.setup,setup);
    assert.match(reply.message,/当前对话/);
    assert.doesNotMatch(reply.message,/已开启了协作|按入组指南回复/);
    if (folder==="unknown") assert.doesNotMatch(reply.message,/未关联/);
  }
});

test("the same Claude installation distinguishes evidence, language and chat from folder", async t => {
  const home = mkdtempSync(join(tmpdir(),"everos-ux-"));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const env = { HOME:home, LANG:"en_US.UTF-8", EVEROS_URL:"http://127.0.0.1:9000", EVEROS_KEY:"test-credential" };
  const me = {subject:{id:"sample"},projects:[{id:"P",name:"Demo",access:"member"}]};
  const config = {...loadConfig(env),fetchImpl:async url => Response.json({data:url.endsWith("/me") ? me :
    url.endsWith("/assistant-scope") ? {outside_projects:true,project_modes:{}} : {items:[]}})};
  const status = async (id, patch, args={language:"zh"}, lang="auto") => {
    updateState(config.dataDir,id,{connKey:connectionKey(config),...patch});
    const result=await runWorkspaceTool("everos_status",args,{config:{...config,lang},env,sessionId:id,locale:"zh-CN"});
    assert.ok(result.ok,result.text);
    return JSON.parse(result.text);
  };
  const project={destination:"project",boundProject:{id:"P"}};
  const start=await status("first",project);
  const active=await status("active",{...project,captured:true,recalled:true});
  assert.equal(start.memory_readiness,"unverified");
  assert.equal(active.memory_readiness,"ready");
  assert.match(start.message,/尚未确认/);
  assert.match(active.message,/已确认自动保存和回忆/);
  assert.equal(active.hooks,"not_verified");
  assert.doesNotMatch(start.message,/审核|重装|已开启了协作/);
  assert.match((await status("another",project,{})).message,/已连接/);
  assert.match((await status("explicit",project,{language:"zh"},"en")).message,/connected/);
  const personal=await status("personal",{destination:"personal",project:null});
  assert.match(personal.message,/当前对话归个人/);
  assert.doesNotMatch(personal.message,/当前文件夹未关联/);
  const compact=await status("check-project",project,{language:"zh",view:"onboarding",project_id:"P"});
  assert.equal(compact.subject_id, "sample");
  assert.equal(compact.requested_project.project_id, "P");
  assert.equal(compact.requested_project.access, "member");
  assert.equal(compact.automatic_memory,undefined);
  assert.equal(compact.next,undefined);
  const bad=await runWorkspaceTool("everos_status",{language:"anything"},{config,env,sessionId:"bad"});
  assert.equal(bad.ok,false);
});

test("first connection explains personal memory without upgrading permission to proof of recall", () => {
  const personal = {source_status:"empty"};
  const reply = evidence => firstUseReply({personal, ...evidence}, "", true).message;
  assert.match(reply({personalMemory:"captured"}), /积累记忆/);
  assert.doesNotMatch(reply({personalMemory:"captured"}), /verified|已召回|自动保存|项目|技术|版本/);
  assert.match(reply({personalMemory:"enabled"}), /已开启自动记忆/);
  assert.match(reply({personalMemory:"off"}), /没有开启自动记忆/);
  assert.doesNotMatch(reply({}), /积累记忆|已开启自动记忆/);
  assert.match(firstUseReply({space_action:"connected",personalMemory:"captured"}, "", false).message, /memory/i);
  assert.doesNotMatch(reply({welcome:{},personal:undefined,personalMemory:"captured"}), /积累记忆/);
});

test("a failed browser launch offers only the local navigation link and never waits for a hidden page", async () => {
  const reviewUrl="https://example.org/join/assistant#pair=claude-code."+"a".repeat(64);
  const fallback="http://127.0.0.1:1234/everos/confirm/"+"b".repeat(48);
  const review={ok:true,pending:true,reviewUrl,message:"Check",navigation:async()=>fallback};
  await presentReview(review, {}, "system", ()=>false);
  assert.ok(review.message.includes(fallback));
  assert.ok(!JSON.stringify(review).includes("#pair="));
  assert.match(review.message,/purpose="status"/);
  assert.doesNotMatch(review.message, /#pair=|purpose="continue"/);
  assert.match(review.message,/连接好了/);
  assert.ok(!JSON.stringify(review.data).includes(fallback));
  const {includesCredential,redactInviteCodes}=await import("../adapters/services/invitations/input-format.js");
  assert.ok(includesCredential(fallback));
  assert.equal(redactInviteCodes(fallback),"[redacted-invite-code]");
});

test("local navigation is bound to one pending request and cannot grant consent", async t => {
  const {serveNavigation}=await import("../infra/loopback.js");
  const target="https://example.org/join/assistant#pair=claude-code."+"a".repeat(64);
  let active=true;
  t.after(()=>{active=false;});
  const link=await serveNavigation(target,()=>active);
  assert.match(link,/^http:\/\/127\.0\.0\.1:\d+\/everos\/confirm\/[a-f0-9]{48}$/);
  const visit=(url,method="GET")=>fetch(url,{method,redirect:"manual"});
  assert.equal((await visit(link+"x")).status,404);
  assert.equal((await visit(link,"POST")).status,405);
  assert.equal((await visit(link,"HEAD")).headers.get("location"),null);
  assert.equal((await visit(link)).status,403); // fetch is not a browser navigation
  const page=await navigate(link);
  assert.equal(page.statusCode,302);
  assert.equal(page.headers.location,target);
  assert.equal(page.headers["cache-control"],"no-store");
  active=false;
  assert.ok(await navigate(link).then(r=>r.statusCode===410,()=>true));
  active=true;
  assert.ok(await navigate(link).then(r=>r.statusCode===410,()=>true),"a stale link must not revive");
});

function navigate(url) {
  return new Promise((resolve,reject) => {
    get(url,{headers:{"sec-fetch-mode":"navigate"}},res => {
      res.resume();
      resolve(res);
    }).once("error",reject);
  });
}

test("installed Claude connector gives the original chat a working fallback without exposing the request", async t => {
  const {handleInvitation}=await import("../claude-code/hooks/scripts/lib/handle-invitation.js");
  const {cancelPairing}=await import("../claude-code/hooks/scripts/lib/pairing-worker.js");
  const home=mkdtempSync(join(tmpdir(),"everos-redirect-"));
  const origin="http://127.0.0.1:1";
  const env={HOME:home,EVEROS_CLOUD_URL:origin,EVEROS_CLOUD_WEB_URL:origin+"/everos2",EVEROS_NO_BROWSER:"1"};
  const config=loadConfig(env);
  t.after(()=>{cancelPairing(config,env);rmSync(home,{recursive:true,force:true});});
  const opaque="fa".repeat(16);
  const result=await handleInvitation({code:"https://everos.evermind.ai/connect#v1.local.connect."+opaque,
    action:"join",browser:"system"},{env,sessionId:"sample",config});
  assert.equal(result.data?.status,"awaiting_confirmation");
  assert.ok(!result.message.includes(opaque));
  const link=result.message.match(/http:\/\/127\.0\.0\.1:\d+\/everos\/confirm\/[a-f0-9]{48}/)?.[0];
  assert.ok(link,"local fallback is missing");
  const signal=AbortSignal.timeout(2000);
  await runWorkspaceTool("everos_status",{purpose:"status"},{env,config,sessionId:"sample",signal});
  assert.equal(signal.aborted,false,"progress-only status must not wait for the page to open");
  const other=await handleInvitation({code:"https://everos.evermind.ai/connect#v1.local.connect."+opaque,
    action:"join",browser:"system"},{env,sessionId:"different",config});
  assert.doesNotMatch(JSON.stringify(other),/everos\/confirm|#pair=|connection_request_id/);
  const remote=await handleInvitation({code:"https://everos.evermind.ai/connect#v1.local.connect."+opaque,
    action:"join",browser:"in_app"},{env:{...env,SSH_CONNECTION:"remote"},sessionId:"sample",config});
  assert.doesNotMatch(JSON.stringify(remote),/everos\/confirm|#pair=|connection_request_id/);
  const {headers}=await navigate(link);
  const url=new URL(headers.location);
  assert.equal(url.origin,origin);
  assert.equal(url.pathname,"/join/assistant");
  assert.equal(new URLSearchParams(url.hash.slice(1)).get("connection_request_id"),opaque);
  cancelPairing(config,env);
  assert.ok(await navigate(link).then(r=>r.statusCode===410,()=>true));
});

test("personal feedback respects this chat, recording permission and runtime evidence", async () => {
  const {personalMemory}=await import("../core/connection/connection-policy.js");
  const scope={outside_projects:true,project_modes:{}};
  const memory=(runtime, project=null, paused=false)=>personalMemory(scope,[],project,runtime,paused);
  const live={capture:"observed_in_session",upload:true,hooks:"not_verified"};
  assert.equal(memory(live),"captured");
  assert.equal(memory({upload:true,hooks:"trusted"}),"enabled");
  assert.equal(memory({upload:true}),undefined);
  assert.equal(memory(live,"project"),undefined);
  assert.equal(memory(live,null,true),"off");
  assert.equal(memory({...live,hooks:"untrusted"}),undefined);
  assert.equal(memory({...live,hooks:"disabled"}),"off");
  assert.equal(personalMemory(scope,[],undefined,live,false),undefined);
  assert.equal(personalMemory({...scope,outside_projects:false},[],null,live,false),"off");
});
