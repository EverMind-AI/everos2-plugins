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
    assert.equal(review.message.split(reviewUrl).length,2);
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
  const bad=await runWorkspaceTool("everos_status",{language:"anything"},{config,env,sessionId:"bad"});
  assert.equal(bad.ok,false);
});
