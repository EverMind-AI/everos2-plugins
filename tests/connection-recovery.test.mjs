import test from "node:test";
import assert from "node:assert/strict";
import { createServer, get } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { receiveCredential } from "../adapters/services/cloud/claim-api.js";
import { loadConfig } from "../claude-code/hooks/scripts/lib/config.js";
import { handleInvitation } from "../claude-code/hooks/scripts/lib/handle-invitation.js";
import { cancelPairing, pairingStatus } from "../claude-code/hooks/scripts/lib/pairing-worker.js";
import { pairingPath } from "../claude-code/hooks/scripts/lib/application-store.js";
import { loadPairing, savePairing } from "../claude-code/hooks/scripts/lib/pairing-store.js";

const first = "ab".repeat(16), second = "cd".repeat(16);
const link = result => result.message.match(/http:\/\/127\.0\.0\.1:\d+\/everos\/confirm\/[a-f0-9]{48}/)?.[0];

function navigate(url) {
  return new Promise((resolve, reject) => {
    get(url, { headers: { "sec-fetch-mode": "navigate" } }, res => {
      res.resume();
      resolve(res.headers.location && new URLSearchParams(new URL(res.headers.location).hash.slice(1)));
    }).once("error", reject);
  });
}

async function setup(t, error) {
  const home = mkdtempSync(join(tmpdir(), "everos-recovery-"));
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(error ? 409 : 200, {"content-type":"application/json"});
    res.end(JSON.stringify(error ? { error: {code:error} } : { data:{status:"awaiting_confirmation"} }));
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const env = { HOME:home, EVEROS_CLOUD_URL:url, EVEROS_CLOUD_WEB_URL:url+"/everos2", EVEROS_NO_BROWSER:"1" };
  const config = loadConfig(env), file = pairingPath(config);
  t.after(() => { cancelPairing(config,env); server.close(); rmSync(home,{recursive:true,force:true}); });
  const connect = (id, sessionId="sample") => handleInvitation({
    code:"https://everos.evermind.ai/connect#v1.local.connect."+id, action:"join", browser:"in_app",
  }, {env,sessionId,config});
  return {env, config, connect, file, status:()=>pairingStatus(config,env), consoleUrl:env.EVEROS_CLOUD_WEB_URL};
}

test("a new console request supersedes only this chat's old confirmation, never an application", async t => {
  const {connect, status} = await setup(t);
  const old = link(await connect(first));
  const original = await navigate(old);
  const pending = status();
  assert.match(pending.next,/new .*everos_join/i);
  assert.doesNotMatch(JSON.stringify(pending),/everos\/confirm|#pair=/);
  assert.equal(link(await connect(second,"another")),undefined);
  const refreshed = link(await connect(first));
  assert.notEqual(old,refreshed);
  assert.equal((await navigate(refreshed)).get("pair"),original.get("pair"));
  const fresh = link(await connect(second));
  const target = await navigate(fresh);
  assert.equal(target.get("connection_request_id"),second);
  assert.notEqual(target.get("pair"),original.get("pair"));
  assert.equal(await navigate(old).catch(()=>undefined),undefined);
});

test("local timeout cannot prove remote expiry or silently restart the same console request", async t => {
  const {connect,file,status} = await setup(t);
  await connect(first);
  savePairing(file,{...loadPairing(file),until:Date.now()-1});
  assert.equal(status()?.stage,"confirmation_timeout");
  assert.equal(link(await connect(first)),undefined);
  assert.ok(link(await connect(second)));
});

test("a server expiry stops the worker and exposes only the configured console, never a stale confirmation", async t => {
  const {connect,file,status,consoleUrl} = await setup(t,"authorization_expired");
  await connect(first);
  for(let i=0;i<100 && loadPairing(file).verifier;i++) await wait(35);
  assert.equal(status()?.stage,"confirmation_expired");
  assert.ok(status().next.includes(consoleUrl));
  assert.doesNotMatch(JSON.stringify(loadPairing(file)),/verifier|connectionRef/);
  const blocked = await connect(first);
  assert.equal(blocked.ok,false);
  assert.doesNotMatch(JSON.stringify(blocked),/everos\/confirm|#pair=/);
  assert.ok(link(await connect(second)));
});

test("only explicit expiry closes an unsubmitted console request",async()=>{
  for(const [status,code,failure,extra] of [
    [409,"authorization_expired","confirmation_expired"],[409,"key_limit","key_limit"],
    [409,"target_mismatch","needs_confirmation"],[429,"authorization_expired","unverified"],
    [503,"authorization_expired","unverified"],[409,"authorization_expired","needs_confirmation",{request_id:"submitted"}],
  ]) {
    const result=await receiveCredential({server:"https://example.org",connectionRequest:true,...extra},null,"test","device",undefined,
      async()=>new Response(JSON.stringify({error:{code}}),{status}));
    assert.equal(result.failure,failure);
  }
});

test("a signed-in membership lookup separates expiry from a different destination and service outage", async () => {
  const {accessClaims} = await import("../adapters/services/onboarding-api.js");
  const server = "http://127.0.0.1:8200";
  const env = {EVEROS_CLOUD_URL:server,EVEROS_CLOUD_WEB_URL:server+"/everos2"};
  const cfg = {url:server,pluginConfig:"/dev/null"};
  const request = accessClaims(cfg,server,env,true).request(first,cfg,{},env);
  for(const [status,code,expired] of [[409,"authorization_expired",true],[409,"target_mismatch",false],[503,"authorization_expired",false]]) {
    const result=await request.membership("test",undefined,
      async()=>new Response(JSON.stringify({error:{code}}),{status}));
    assert.equal(!!result.expired,expired);
  }
});

test("onboarding delivers the current action once, never repeats a stale link or reports server expiry from a clock", async t => {
  const {env, config, file, consoleUrl} = await setup(t);
  const {runWorkspaceTool} = await import("../claude-code/hooks/scripts/lib/workspace.js");
  const options = {env,config,sessionId:"sample"};
  const view = {view:"onboarding",language:"zh"};
  const status = async (extra = {}) => JSON.parse((await runWorkspaceTool("everos_status",{...view,...extra},options)).text);
  const initial = await status();
  assert.equal(initial.connection,"not_configured");
  assert.ok(initial.automation.loaded_version);
  assert.equal(initial.next,undefined);
  const result = await handleInvitation({...view, action:"join",browser:"in_app",
    code:"https://everos.evermind.ai/connect#v1.local.connect."+first},options);
  const action = link(result);
  assert.ok(action);
  assert.doesNotMatch(result.message,/#pair=|v1\.local|session_recording|[0-9a-f]{64}/);
  assert.match(result.message,/连接好了/);
  assert.equal((await status()).stage,"awaiting_confirmation");
  savePairing(file,{...loadPairing(file),until:Date.now()-1});
  const timeout = await status();
  assert.equal(timeout.stage,"confirmation_timeout");
  assert.ok(!JSON.stringify(timeout).includes(consoleUrl));
  assert.match(timeout.message,/确认了吗/);
  const clicked = await status({confirmation:"clicked"});
  assert.ok(!JSON.stringify(clicked).includes(consoleUrl));
  assert.match(clicked.message,/不用重复/);
  const fresh = await status({confirmation:"not_clicked"});
  assert.ok(fresh.message.includes(consoleUrl));
  assert.ok(!JSON.stringify(fresh).includes(action));
  assert.equal((await runWorkspaceTool("everos_status",{...view, confirmation:"maybe"},options)).ok,false);
  assert.doesNotMatch(timeout.message,/过期|服务端|本地|重装|everos_status|expired|confirm\//);
  assert.match(timeout.message,/确认/);
  assert.equal(timeout.next,undefined);
  assert.equal(timeout.hooks,undefined);
  assert.equal((await status()).stage,"confirmation_timeout");
  assert.equal((await runWorkspaceTool("everos_status",{view:"bad"},options)).ok,false);
});
