import assert from "node:assert/strict";
import { test } from "node:test";
import { hosts, lib } from "../build/plugin-registry.mjs";
import { declaredPorts } from "../build/bindings.mjs";
import { resultCases } from "./port-results.mjs";

const personal = "https://example.test";
const account = "https://api.example.test";
const env = { EVEROS_CLOUD_URL:account, EVEROS_CLOUD_WEB_URL:"https://web.example.test" };
const addresses = [personal, account];
const code = "abcdef".repeat(5);

// Include non-enumerable properties and class methods. A route factory or a
// transport object can escape without appearing in JSON or exported names.
function surface(value) {
  const keys = new Set();
  for (let item = value; item && item !== Object.prototype; item = Object.getPrototypeOf(item)) {
    for (const key of Reflect.ownKeys(item)) if (key !== "constructor") keys.add(String(key));
  }
  return [...keys].sort();
}

function exact(view, names) {
  assert.deepEqual(surface(view), names.split(" ").filter(Boolean).sort());
}

const serviceFields = "canReuseSubject listApplications acceptsReceipt progress authorizationHint";
const invitationFields = "supportsMemberReview canReuseSubject collectProfile checkExisting acceptsReceipt matchesAddress preview requiresProof requiresPairing validateReply verify status binding exchange page canSignIn";

function invitationContract(api, server) {
  const target = api.serviceFor({}, server, env);
  exact(target, serviceFields);
  const input = api.resolveInvitation(code, {url:server}, server, env);
  exact(input, "code targetUrl service device invitation reviewSecret signIn membershipOnly");
  assert.equal(input.targetUrl, server);
  assert.equal(input.reviewSecret, code);
  exact(input.service, invitationFields);
  assert.equal(input.service.canSignIn, server === account);
  assert.equal(input.service.acceptsReceipt(input.service.binding), true);
  const other = api.serviceFor({}, server === account ? personal : account, env);
  assert.equal(other.acceptsReceipt(input.service.binding), false);
}

test("each service port limits the actual callable capabilities, including nested results", async () => {
  const api = await import("#everos/identity");
  for (const server of addresses) invitationContract(api, server);
});

test("a changed exchange target or grant is rejected locally, not reported as a lost reply", async () => {
  const api = await import("#everos/exchange");
  const { resolveInvitation } = await import("#everos/invitation");
  for (const server of addresses) {
    const { service, device } = resolveInvitation(code, {url:server}, server, env);
    const original = { target:server, service, code, device, signal:AbortSignal.abort() };
    for (const change of [{target:server + "/other"}, {code:"b".repeat(30)}, {device:!device}]) {
      assert.deepEqual(await api.exchangeInvitation({ ...original, ...change }),
        { problem:"changed", definitive:true });
    }
  }
});

test("independent installs expose the same port, old service entry points still speak the original protocol", async () => {
  for (const host of Object.keys(hosts)) {
    const load = name => import("../" + host + "/" + lib + name + ".js");
    const api = await load("onboarding-api");
    const previous = await load("service");
    const oldInput = await load("invite-code");
    for (const server of addresses) {
      invitationContract(api, server);
      const path = server === account ? "invites/redeem" : "collab/invites/redeem";
      assert.equal(previous.serviceFor({}, server, env).route(false), path);
      assert.equal(oldInput.resolveInvitation(code, {}, server, env).route, path);
    }
  }
});

const clientMethods = "linkDir server identity listJoinRequests changeRecording assistantScope recordingCheck me status openSession getSession getProject add consolidate getTask projectImport createImport getImport listImports updateImport reportActivity endActivity navigation handoffTask search listMemories getProfile putDocument";
const projectMethods = "getProject createProject attachAnchor readFeature setFeature coldstart wikiConfig listSources sourceKinds createSource getSource checkSource browseSource updateSource syncSource";

test("memory, history and project clients cannot provide an arbitrary request builder", async () => {
  const { createClient } = await import("#everos/memory-client");
  const { historyClient, importClient } = await import("#everos/history-api");
  const { projectClient, projectOperations } = await import("#everos/projects");
  for (const server of addresses) {
    const cfg = { url: server };
    for (const client of [createClient(cfg), historyClient(cfg), importClient(cfg, {})]) {
      exact(client, clientMethods);
      exact(projectClient(client), projectMethods);
    }
    exact(projectOperations(), projectMethods);
  }
  for (const host of Object.keys(hosts)) {
    const load = name => import("../" + host + "/" + lib + name + ".js");
    const { createClient: assembled } = await load("memory-api");
    exact(assembled({ url: personal }), clientMethods);
    assert.equal(typeof (await load("everos")).createClient({ url: personal }).workspace, "function");
  }
});

test("private receipt markers stay in persistence and never choose a different service", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { records, saveRecords } = await import("#everos/application-store");
  const legacy = await import("../infra/application-store.js");
  const { resolveInvitation } = await import("#everos/invitation");
  const { serviceFor } = await import("#everos/identity");
  const dir = mkdtempSync(tmpdir() + "/ports-");
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const cfg = { clientConfig:dir + "/client" };
  for (const server of addresses) {
    const service = resolveInvitation(code, {}, server, env).service;
    exact(service.binding, "approvalBinding");
    exact(service.binding.approvalBinding, ""); // no readable protocol fields
    const row = { ...service.binding, server, context:"a".repeat(64), baseline:"a", revision:"1" };
    saveRecords(cfg, [row]);
    assert.equal(legacy.records(cfg)[0].paired, server === account);
    const [current] = records(cfg);
    assert.equal("paired" in current, false);
    assert.equal(serviceFor({}, server, env).acceptsReceipt(current), true);
    assert.equal(serviceFor({}, server === account ? personal : account, env).acceptsReceipt(current), false);
    assert.throws(() => saveRecords(cfg, [{ ...current, deployment:"wrong" }]));
    assert.throws(() => saveRecords(cfg, [{ ...current, approvalBinding:{} }]));
  }
});

// Inspect the actual bindings for every port. New object-valued exports need
// an explicit review even if no application currently calls them.
const objects = ["history-inputs.adapters", "history-inputs.pluginHosts", "history-catalog.hosts"];
const strings = ["identity.envHint", "identity.keyLimit", "identity.ownerHint", "invitation.signInCommand"];

function neutral(value, path = "result", seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  const privateNames = /^(route|gateway|deployment|provider|paired|cloudInvite|browserLogin|invitationPrefix|receiptScope|claimsPath|exchangeFailure|describePreview|workspace|claims|acceptsForm|linkInvites|reasonCode)$/;
  for (const key of Reflect.ownKeys(value)) {
    assert.doesNotMatch(String(key), privateNames, path + "." + String(key));
    neutral(value[key], path + "." + String(key), seen);
  }
}

test("every declared operation has a runtime result check, including async and standalone exports", async t => {
  const cases = await resultCases(t);
  const failures = [];
  const seen = [];
  for (const [specifier, { operations }] of declaredPorts()) {
    const mod = await import(specifier);
    for (const operation of operations) {
      const name = specifier.slice("#everos/".length) + "." + operation;
      const value = mod[operation];
      if (typeof value === "function") {
        const input = cases[specifier.slice(8)]?.[operation];
        assert.ok(Array.isArray(input), "Missing runtime case: " + name);
        try {
          neutral(await value(...input), name);
        } catch (error) {
          failures.push(name + ": " + error.message);
        }
        delete cases[specifier.slice(8)][operation];
        continue;
      }
      assert.equal(typeof value, objects.includes(name) ? "object" : "string", name);
      neutral(value, name);
      seen.push(name);
    }
  }
  assert.deepEqual(seen.sort(), [...objects, ...strings].sort());
  assert.deepEqual(failures, []);
  for (const [port, unused] of Object.entries(cases)) assert.deepEqual(Object.keys(unused), [], port);
});

test("login, pairing and new or old sign-in inputs expose matching actions, never registrations", async () => {
  const { resolveInvitation, signInCommand, publicJoinResult } = await import("#everos/invitation");
  const { accessClaims } = await import("#everos/claims");
  const { selectTarget, claimBinding, restoreBinding } = await import("#everos/target");
  const { connectionEntry, serviceFor, visibleIdentity } = await import("#everos/identity");
  const { browserAccess } = await import("#everos/website");
  const { setupEvent, sessionEvent } = await import("#everos/host-input");
  assert.equal(signInCommand, "sign-in");
  for (const server of addresses) {
    const cfg = { url:server };
    const byAddress = resolveInvitation(server, cfg, server, env);
    exact(byAddress, "targetUrl signIn membershipOnly reuseSelected pair address canSignIn");
    const snapshot = selectTarget(cfg, server, env);
    exact(snapshot, "server revision");
    assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
    exact(connectionEntry(cfg, env), "canPair hint");
    exact(browserAccess(cfg, "codex", env), server === account ? "kind url" : "kind url local approve");
    assert.equal(typeof serviceFor(cfg, server, env).authorizationHint, "string");
    const claims = accessClaims(cfg, server, env);
    const binding = claimBinding(cfg, server, env);
    if (server !== account) {
      assert.equal(claims, null);
      assert.equal(binding, null);
      continue;
    }
    exact(binding, "server web");
    assert.deepEqual(restoreBinding(cfg, {gateway:server, web:binding.web}, env), binding);
    const login = resolveInvitation(signInCommand, cfg, undefined, env);
    assert.deepEqual(resolveInvitation("cloud", cfg, undefined, env), login);
    assert.equal(login.pair, signInCommand);
    exact(claims, "request receive status verify");
    for (const token of [login.pair, "a".repeat(26), "evr-inv-" + "a".repeat(32)]) {
      const request = claims.request(token, cfg, {}, env);
      exact(request, "target available signIn membershipOnly project connectionRequest matches invite url membershipResult membership");
      const identity = { subject:{ id:"P" }, space_id:"S", provider:"internal" };
      const receipt = request.membershipResult({}, identity);
      exact(receipt, "status kind key_reused subject_id space_id");
      const event = { session_id:"session", prompt:token };
      neutral([login, request, receipt, visibleIdentity(server, identity), setupEvent(event), sessionEvent(event)]);
    }
  }
  const result = publicJoinResult({ status:"joined", space_name:"S", provider:"internal", route:"private" });
  assert.deepEqual(result, { status:"joined", space_name:"S" });
});

test("nested service replies keep membership, pagination and settings while dropping protocol metadata", async () => {
  const { identityResult, previewDetails, grantResult, reviewDecision, verifiedCallback, ownApplications } =
    await import("../adapters/services/results.js");
  const { memoryOperations } = await import("../adapters/services/client-view.js");
  const internal = { provider:"internal", route:"private", paired:true, arbitrary:{ claims:{} } };
  const subject = { id:"P", name:"Member", role:"admin" };
  const project = { id:"A", name:"Alpha", access:"member", archived_at:null };
  const identity = { subject, projects:[project], is_team_admin:true, has_more:true, next_cursor:"more" };
  const raw = { ...identity, ...internal, subject:{ ...subject, ...internal }, projects:[{...project, ...internal}] };
  const check = data => assert.deepEqual(data, identity);
  check(identityResult(raw));
  verifiedCallback(check)(raw);
  const client = memoryOperations({ identity:() => raw, me:() => raw,
    assistantScope:() => ({...internal, outside_projects:false, project_modes:{}}),
    changeRecording:() => ({...internal, outside_projects:true, project_modes:{A:"readonly"}}),
    recordingCheck:() => ({...internal, pause:true, pending_approval:true}) });
  check(await client.me());
  check(await client.identity());
  assert.deepEqual(await client.assistantScope(), { outside_projects:false, project_modes:{} });
  assert.deepEqual(await client.changeRecording({outside_projects:true}), {outside_projects:true, project_modes:{A:"readonly"}});
  assert.deepEqual(await client.recordingCheck([]), {pause:true, pending_approval:true});
  const data = { ...internal, project_id:"A", status:"joined", subject_id:"P", key_reused:true,
    require_approval:true, outside_projects:false };
  assert.deepEqual(ownApplications({ ...internal, items:[data] }), { items:[{ project_id:"A", status:"joined" }] });
  assert.deepEqual(previewDetails(data), { project_id:"A", status:"joined", subject_id:"P", require_approval:true });
  assert.deepEqual(grantResult(data), { project_id:"A", status:"joined", subject_id:"P", key_reused:true });
  assert.deepEqual(reviewDecision(data), { status:"joined", outside_projects:false });
  assert.equal(raw.subject.provider, "internal");
});
