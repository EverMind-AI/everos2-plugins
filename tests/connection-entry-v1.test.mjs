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

test("older claim responses cannot add history permission to a connection", async () => {
  const { grantResult } = await import("../adapters/services/results.js");
  const grant = { status:"joined", subject_id:"alice", space_id:"space", connection_request_id:opaque };
  assert.deepEqual(grantResult({...grant, personal_history:{authorized:true, subject_id:"alice", space_id:"space"}}), grant);
  const { firstUseReply } = await import("../core/onboarding/onboarding-outcome.js");
  const runtime = { space_action:"connected", personalMemory:"enabled", hooks:"not_verified" };
  const reply = firstUseReply(runtime, "", true);
  assert.equal(reply.connection,"verified");
  assert.match(reply.message, /自动记忆/);
  assert.doesNotMatch(JSON.stringify(reply), /unverified|not_verified|hooks|就绪/);
  assert.match(firstUseReply(runtime, "请在助手中审核。", true).message, /请在助手中审核/);
  assert.equal(firstUseReply({}, "", true),undefined);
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
