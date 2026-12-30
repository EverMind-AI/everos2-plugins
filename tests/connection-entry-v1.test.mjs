import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolveInvitation, accessClaims } from "../adapters/services/onboarding-api.js";
import { includesCredential, validReviewLink, redactInviteCodes } from "../adapters/services/invitations/input-format.js";
import { claimTargetMatches } from "../core/onboarding/claim-credential.js";

const opaque = "a4".repeat(16);
const link = (env, kind = "connect", value = opaque) => "https://everos.evermind.ai/connect#v1." + [env,kind,value].join(".");
const local = "http://127.0.0.1:8723";
const localhost = { EVEROS_CLOUD_URL:local, EVEROS_CLOUD_WEB_URL:local + "/everos2" };
const config = { url: local, pluginConfig:"/dev/null" };
const resolve = (input, env = localhost) => resolveInvitation(input, config, null, env);
const hash = value => createHash("sha256").update(value).digest("hex");

test("one connection link selects a fixed deployment independently of previous settings", () => {
  for (const [env, server, web] of [
    ["prod","https://evermemos-gateway-v2.aws.evermind.ai","https://everos.evermind.ai"],
    ["local",local,local],
  ]) {
    const request = resolve(link(env));
    assert.equal(request.targetUrl, server);
    assert.equal(request.pair, opaque);
    const claim = accessClaims(config, server, localhost).request(opaque, config, {}, localhost);
    const dest = new URL(claim.url("codex","1".repeat(64), false));
    assert.equal(dest.origin, web);
    assert.equal(dest.pathname, "/join/assistant");
    assert.equal(dest.search, "");
    assert.equal(new URLSearchParams(dest.hash.slice(1)).get("connection_request_id"), opaque);
    assert.ok(validReviewLink(dest, false, "codex", env === "local"));
    assert.ok(includesCredential(link(env)));
    assert.ok(!redactInviteCodes(link(env)).includes(opaque));
    assert.equal(resolve(link(env, "invite", "Q".repeat(26))).targetUrl, server);
  }
});

test("the connection review page resolves the target by request id even when the host supplies labels", () => {
  const expected = { expectedTarget: "Test team", expectedProject: "Replay" };
  const claim = accessClaims(config, local, localhost).request(opaque, config, expected, localhost);
  for (const connected of [false, true]) {
    const dest = new URL(claim.url("codex", "1".repeat(64), connected));
    const params = new URLSearchParams(dest.hash.slice(1));
    assert.deepEqual([...params.keys()], ["pair", "connection_request_id"]);
    assert.equal(params.get("connection_request_id"), opaque);
    assert.equal(params.get("pair"), "codex." + "1".repeat(64) + (connected ? ".connected" : ""));
  }
  const receipt = { status: "joined", connection_request_id: opaque, project_name: "Replay", space_name: "Test team" };
  assert.equal(claim.matches(receipt), true);
  assert.equal(claim.matches({ ...receipt, project_name: "Other" }), false);
  const invite = accessClaims(config, local, localhost).request("Q".repeat(26), config, expected, localhost);
  const hints = new URLSearchParams(new URL(invite.url("codex", "1".repeat(64), false)).hash.slice(1));
  assert.equal(hints.get("target"), expected.expectedTarget);
  assert.equal(hints.get("project"), expected.expectedProject);
});

test("private deployments reject missing, untrusted or mismatched origins before redemption", () => {
  for (const stage of ["dev", "test"]) {
    const pair = Buffer.from("https://gateway.example.org\nhttps://web.example.org/everos2").toString("base64url");
    for (const action of ["connect", "invite"]) {
      const code = action === "connect" ? opaque : "Q".repeat(26);
      for (const target of [stage, stage + "." + pair, "prod." + pair, "local." + pair]) {
        const entry = link(target, action, code);
        assert.equal(resolve(entry).ok, false);
        assert.ok(!redactInviteCodes(entry).includes(code));
      }
    }
  }
});

test("malformed entry, ambiguous, cross-origin and unconfigured local links stop before fallback", () => {
  const sample = link("dev","invite","evr-inv-" + "a".repeat(80));
  for (const bad of [sample.replace("everos.evermind.ai","untrusted.invalid"), sample.replace(".dev.",".other."),
    link("prod", "connect", "Q".repeat(26)), sample + "?extra", sample + " " + sample,
    link("dev").replace("https:", "http:"), sample.replace("/connect", "/other"), link("dev").replace(".dev.",".oss.")]) {
    assert.equal(resolve(bad).ok, false);
  }
  assert.equal(resolve(link("local"), {}).ok, false);
  assert.equal(resolve(link("local"), {...localhost,EVEROS_CLOUD_WEB_URL:"http://localhost:8723"}).ok,false);
});

test("only a verified request can resolve a project alongside a personal connection", () => {
  const receipt = { connectionRequest:true, context:hash(opaque) };
  const reply = { connection_request_id:opaque, project_id:"P" };
  assert.equal(claimTargetMatches(receipt, reply), true);
  assert.equal(claimTargetMatches(receipt, {...reply,connection_request_id:"b".repeat(32)}), false);
  assert.equal(claimTargetMatches(receipt, {project_id:"P"}), false);
});

test("a single authenticated project read distinguishes partial, empty, denied and unverified material", async () => {
  const { projectSources } = await import("../adapters/services/project-api.js");
  let requests = 0;
  const source = {kind:"activity", ref:"task:1", actor:"Lin", assignee:"Mo", title:"Review", text:"Under review."};
  for (const [status, data, expected] of [
    [200,{project_id:"P", source_status:"ready",sources:[{...source,private_note:"hidden"}]},"ready"],
    [200,{project_id:"P", source_status:"empty",sources:[]},"empty"],
    [200,{project_id:"Q", source_status:"empty",sources:[]},"unavailable"],
    [200,{project_id:"P", source_status:"ready",sources:[{...source,text:link("prod")}]},"unavailable"],
    [403,null,"denied"],[503,null,"unavailable"]
  ]) {
    const before = requests;
    const cfg = {url:local, key:"test-only", fetchImpl:async (url,options)=>{
      requests++;
      assert.equal(url,local + "/api/v3/collab/projects/P/welcome");
      assert.equal(options.method,"GET");
      assert.equal(options.headers.authorization,"Bearer test-only");
      return Response.json(data ? {data} : {error:{code:"failed"}}, {status});
    }};
    const result = await projectSources(cfg, "P", null, AbortSignal.timeout(500));
    assert.equal(result.source_status, expected);
    assert.deepEqual(result.sources, expected === "ready" ? [source] : []);
    assert.equal(requests-before,1);
  }
});

test("personal permission is restricted to one verified host, session, space and identity", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(),"personal-binding-"));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const { rememberPersonal, reservePersonal, sessionOrigin } = await import("../core/onboarding/pending-join.js");
  const config = { url:local, key:"fictional", clientConfig:join(home,"client.json"), assistant:"codex", spaceId:"S",
    subject:"U", isCurrent:()=>true };
  const row = {server:local, subject_id:"U",space_id:"S",origin:sessionOrigin("conversation")};
  const grant = {authorized:true,subject_id:"U",space_id:"S"};
  assert.equal(rememberPersonal(config, row, {...grant,authorized:false}, config.key), false);
  assert.equal(rememberPersonal(config, {...row,project_id:"P"}, grant, config.key), false);
  assert.equal(rememberPersonal(config, row, {...grant,subject_id:"other"}, config.key), false);
  assert.equal(await reservePersonal(config, "conversation"), false);
  assert.equal(rememberPersonal(config,row,grant,config.key),true);
  for (const mismatch of [{assistant:"pi"},{subject:"other"},{url:"https://other.invalid"},{key:"new"},{spaceId:"other"}]) {
    assert.equal(await reservePersonal({...config,...mismatch},"conversation"),false);
  }
  assert.equal(await reservePersonal(config,"another"),false);
  assert.equal(await reservePersonal(config,"conversation"),true);
  assert.equal(await reservePersonal(config,"conversation"),false);
  assert.equal(rememberPersonal(config,row,grant,config.key),false);
});

test("isolated Codex self-connection returns useful evidence while personal history continues privately", async t => {
  const { KEY } = await import("../claude-code/tests/helpers/fake-engine.js");
  const { loadConfig } = await import("../codex/hooks/scripts/lib/config.js");
  const { rememberPersonal, sessionOrigin } = await import("../codex/hooks/scripts/lib/pending-join.js");
  const { firstPersonal } = await import("../codex/hooks/scripts/lib/onboarding-outcome.js");
  const { mkdtempSync, rmSync, realpathSync, mkdirSync, writeFileSync, utimesSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createFakeImportEngine } = await import("./helpers/import-engine.mjs");
  const engine = await createFakeImportEngine(t);
  const home = realpathSync(mkdtempSync(join(tmpdir(),"first-personal-")));
  t.after(async()=>{rmSync(home,{recursive:true,force:true});});
  const logs = join(home,".codex","sessions");
  mkdirSync(logs,{recursive:true});
  const write = (id, text, time) => {
    const timestamp = new Date(Date.now()-time).toISOString();
    writeFileSync(join(logs,"rollout-"+id+".jsonl"), [
      {type:"session_meta", payload:{id,cwd:home,timestamp}},
      {type:"response_item",timestamp,payload:{type:"message",role:"user",content:[{type:"input_text",text}]}},
      {type:"response_item",timestamp,payload:{type:"message",role:"assistant",content:[{type:"output_text",text:"Done."}]}},
    ].map(row=>JSON.stringify(row)).join("\n")+"\n");
    const quiet = new Date(Date.now() - Math.max(time, 60_000));
    utimesSync(join(logs,"rollout-"+id+".jsonl"), quiet, quiet);
  };
  write("current","private pairing",100);
  write("skip","My password is not to be shared.",500);
  write("new","The checkout tests passed. Next check mobile.",1000);
  write("old","My staging lane uses Tokyo.",30 * 86400000);
  const env = {HOME:home,PATH:process.env.PATH,CODEX_HOME:join(home,".codex"),EVEROS_AUTH__CLIENT_CONFIG:join(home,"client.json")};
  writeFileSync(env.EVEROS_AUTH__CLIENT_CONFIG,JSON.stringify({url:engine.url,key:KEY,subject:"alice"}));
  const config = loadConfig(env);
  const me = {subject:{id:"alice"},projects:[]};
  assert.equal(await firstPersonal(config,me,"current",env),undefined);
  assert.equal(engine.requests.length,0);
  rememberPersonal(config,{server:engine.url,subject_id:"alice",origin:sessionOrigin("current")},
    {authorized:true,subject_id:"alice"},KEY);
  const result = await firstPersonal(config,me,"current",env);
  assert.equal(result?.source_status,"ready");
  const { firstUseReply } = await import("../codex/hooks/scripts/lib/onboarding-outcome.js");
  const runtime = { personal:result, memory_readiness:"unverified", hooks:"not_verified" };
  const active = firstUseReply(runtime, "", true);
  assert.equal(active.personal,result);
  assert.equal(active.connection,"verified");
  assert.doesNotMatch(JSON.stringify(active), /unverified|not_verified|hooks|就绪/);
  assert.match(firstUseReply(runtime, "请在助手中审核。", true).message, /请在助手中审核/);
  assert.equal(firstUseReply({...runtime, personal:undefined}, "", true),undefined);
  assert.match(JSON.stringify(result),/checkout tests/);
  assert.doesNotMatch(JSON.stringify(result),/Tokyo|password|private pairing/);
  for (let i=0;i<120 && engine.reports.filter(r=>r.action==="seal").length < 2;i++) await new Promise(r=>setTimeout(r,50));
  assert.equal(engine.imports.size, 1);
  const [created, ...reports] = engine.reports;
  assert.equal(created.days, "all_personal");
  assert.deepEqual(created.sessions.map(s => [s.session_id, s.destination, s.project_id]),
    [["new", "personal", null], ["old", "personal", null]]);
  assert.doesNotMatch(JSON.stringify(created), /Tokyo|checkout tests|password|private pairing/);
  assert.deepEqual(reports.map(r => r.action), ["claim","confirm","seal","confirm","seal"]);
  assert.ok([...engine.imports.values()][0].sessions.every(s => s.upload_state === "uploaded" &&
    s.messages_confirmed === s.messages_total));
  assert.deepEqual([...engine.sessions.keys()],["new","old"]);
  assert.equal(engine.sessions.get("old").project_id,null);
  assert.match(JSON.stringify(engine.requests),/Tokyo/);
  assert.equal(await firstPersonal(config,me,"current",env),undefined);
});

test("self-hosted direct links bind subpath, verifier, claim, target and project membership", async () => {
  const target = "https://private.example.test/work";
  const token = target + "/connect#v1.oss.connect." + opaque;
  const request = resolve(token);
  assert.equal(request.pair, opaque);
  assert.equal(request.targetUrl,target);
  const claims = accessClaims(config, target, localhost, true);
  const url = claims.request(opaque,config,{},localhost).url("codex", hash("test"));
  assert.equal(url,target+"/connect#approve="+opaque+"."+hash("test"));
  assert.ok(validReviewLink(new URL(url), false, "codex", false));
  assert.ok(includesCredential(url));
  assert.ok(!redactInviteCodes(url).includes(opaque));
  assert.equal(resolve(token.replace(opaque,"evr-inv-"+"a".repeat(32))).ok,false);
  const row = {server:target,context:hash(opaque),connectionRef:opaque,verifier:"b".repeat(64)};
  const waiting = async (addr,req) => {
    assert.equal(addr,target+"/api/v3/connections/claim");
    assert.equal(req.headers.authorization,undefined);
    assert.deepEqual(JSON.parse(req.body),{request_id:opaque,verifier:row.verifier});
    return Response.json({data:{status:"waiting"}});
  };
  assert.equal((await claims.receive(row,null,"codex","device",undefined,waiting)).data.status,"awaiting_confirmation");
  assert.equal((await claims.receive({...row,context:"invalid"},null,"codex","device",undefined,waiting)).failure,"needs_confirmation");
  for (const project of ["A","B"]) {
    const data={status:"joined",kind:"device",project_id:"A",subject_id:"A"};
    const result=await claims.verify({target,data,key:"synthetic",fetchImpl:async ()=>
      Response.json({data:{subject:{id:"A"},projects:[{id:project,access:"admin"}]}})});
    assert.equal(result,project==="A");
  }
});

test("session readiness never upgrades an identity check into proof of memory", async () => {
  const { memoryReadiness } = await import("../core/connection/connection-policy.js");
  const scope={outside_projects:true,project_modes:{}};
  const member=[{id:"P",access:"member"}];
  const observed={capture:"observed_in_session",recall:"observed_in_session"};
  assert.equal(memoryReadiness(scope,member,"P",{}),"unverified");
  assert.equal(memoryReadiness(scope,member,undefined,observed),"unverified");
  assert.equal(memoryReadiness(null,member,"P",observed),"unverified");
  assert.equal(memoryReadiness(scope,member,"P",observed),"ready");
  assert.equal(memoryReadiness(scope,member,null,observed),"ready");
  assert.equal(memoryReadiness(scope,member,null,{...observed,hooks:"untrusted"}),"needs_attention");
  assert.equal(memoryReadiness(scope,[{id:"P",access:"viewer"}],"P",observed),"read_only");
  assert.equal(memoryReadiness(scope,member,"P",observed,true),"off");
  assert.equal(memoryReadiness({...scope,project_modes:{P:"off"}},member,"P",observed),"off");
});
