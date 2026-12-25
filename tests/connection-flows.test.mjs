import { hosts } from "../build/plugin-registry.mjs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseCommand } from "../codex/hooks/scripts/lib/command-input.js";
import { loadConfig } from "../codex/hooks/scripts/lib/config.js";
import { reviewMarker } from "../codex/hooks/scripts/lib/pairing.js";
import { manageProfiles } from "../codex/hooks/scripts/lib/profiles.js";
import store from "../codex/hooks/scripts/lib/profile-store.cjs";
import { inputProblem } from "../codex/hooks/scripts/lib/service.js";
import { forCurrentConnection } from "../codex/hooks/scripts/lib/sync-history.js";

const key = () => randomBytes(30).toString("hex");
const personal = () => ({ url: "http://127.0.0.1:8200", key: key(), subject: "Alex" });

function lab(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, ".config", "everos2", "client.json");
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const env = { HOME: dir };
  const read = (assistant = "codex") => loadConfig(env, { assistant });
  const user = input => manageProfiles(input, read(), env);
  return { file, env, read, user };
}

test("an interrupted switch or removal preserves all bindings and distinguishes an explicit refusal", async t => {
  const { chooseSaved } = await import("../codex/hooks/scripts/lib/profile-menu.js");
  const { chooseConnection } = await import("../codex/hooks/scripts/lib/switch-connection.js");
  const { file, env, read } = lab(t);
  const original = JSON.stringify(personal());
  fs.writeFileSync(file, original);
  for (const [answer, status] of [["cancel", "cancelled"], ["timed_out", "timed_out"],
    ["busy", "busy"], [undefined, "unanswered"], ["unanswered", "unanswered"]]) {
    const config = read();
    const choose = () => answer;
    for (const result of [
      await chooseSaved(config, env, choose),
      await chooseSaved(config, env, ({choices}) => choices ? 2 : answer),
      await chooseConnection({ config, target: "https://new.invalid", rawCode: key(), env, switchPrompt: choose }),
    ]) {
      assert.equal(result.ok, false);
      assert.equal(result.data.status, status);
      assert.equal(/cancelled|已取消/i.test(result.message), answer === "cancel");
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
  }
});

test("legacy assistant file survives import, default selection and attempted removal", async t => {
  const {file, read, user} = lab(t);
  const isolated = path.join(path.dirname(file), "assistants", "codex", "client.json");
  const old = JSON.stringify({...personal(), subject:"Atlas"});
  fs.mkdirSync(path.dirname(isolated), { recursive: true });
  fs.writeFileSync(isolated, old);
  const shared = personal();
  store.write(file, shared);
  assert.equal(read().subject, "Atlas");
  assert.equal(read("cursor").key, shared.key);
  await user("forget codex confirm");
  assert.equal(read().subject, "Atlas");
  await user("default default");
  assert.equal(read().key, shared.key);
  assert.equal(fs.readFileSync(isolated,"utf8"),old);
});

test("removing an older private binding cannot authorize a different default", async t => {
  const { file, read, user } = lab(t);
  const first = personal();
  const other = { ...personal(), subject: "other" };
  fs.writeFileSync(file, JSON.stringify({
    profiles: { first, other }, current: "first", assistants: { codex: "other" },
  }));
  assert.equal(read().subject, "other");
  assert.match(await user("remove other"), /Remove/);
  assert.match(await user("forget other confirm"), /Removed locally/);
  assert.equal(read().connectionState, "needs_confirmation");
  assert.equal(read().key, null);
  assert.equal(read("cursor").key, first.key);
  await user("here first");
  assert.equal(read().key, first.key);
});

test("refreshing an assistant-only connection never creates a shared default", t => {
  const { file, read, env } = lab(t);
  const owner = { ...personal(), env, assistant: "codex", profile: "codex", spaceId: "original", authorized: true };
  store.write(file, { ...owner, independent: true });
  const fresh = key();
  for (const replacement of [owner, { ...owner, key: fresh, recover: true }]) {
    assert.equal(read("cursor").key, null);
    store.write(file, replacement);
    assert.equal(read().key, replacement.key);
    assert.equal(read("cursor").key, null);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.assistants.codex, "codex");
    assert.ok(!saved.default && !saved.current && !saved.key);
  }
});

test("recovery restores only exact targets, including an explicit profile and old readers", t => {
  const {file, read, env} = lab(t);
  const first = personal();
  store.write(file, {...first, spaceId:"one",profile:"work"});
  store.update(file, data => { data.extra = 42; data.profiles.work.extra = true; });
  assert.equal(read("cursor").key,first.key);
  const pinned = {...env,EVEROS_PROFILE:"work"};
  const fresh = key();
  store.write(file,{...first,key:fresh,spaceId:"one",env:pinned,assistant:"codex",recover:true,authorized:true});
  assert.equal(loadConfig(pinned).key,fresh);
  assert.equal(read("cursor").key,fresh);
  const raw = JSON.parse(fs.readFileSync(file));
  assert.equal(raw.profiles[raw.current].key,raw.key);
  assert.equal(raw.extra,42);
  assert.equal(raw.profiles.work.extra,true);
  assert.equal(raw.default,"work");
  const inactive = store.write(file,{...first,key:key(),spaceId:"two",assistant:"codex",recover:true,authorized:true});
  assert.notEqual(inactive,"work");
  assert.equal(read().key,fresh);
  assert.equal(read("cursor").spaceId,"one");
});

test("local choice, cancel and remove require literal input and keep credentials private", async t => {
  const {file, read, user} = lab(t);
  const first = { ...personal(), url: "http://127.0.0.1:1" };
  store.write(file,first);
  store.write(file,{...personal(),profile:"second"});
  const before = fs.readFileSync(file);
  assert.equal(parseCommand("> everos profile default second"),null);
  assert.equal(parseCommand("everos profile default second\ncontinue"),null);
  assert.equal(parseCommand("everos profile list").name,"profile");
  assert.ok(!(await user("list")).includes(first.key));
  await user("remove default");
  await user("forget default");
  await user("cancel");
  assert.deepEqual(fs.readFileSync(file),before);
  await user("here default");
  assert.equal(read().key,first.key);
  assert.equal(read("cursor").profile,"second");
  assert.match(await user("default default"), /verify this identity/);
  assert.equal(read("cursor").profile, "second");
  assert.equal(store.load(file).default, "second");
  assert.match(await user("列表"), /仅当前助手 default/);
  assert.match(await user("设为默认 default"), /无法核验/);
  assert.match(await user("取消"), /已取消/);
  assert.equal(store.load(file).default, "second");
  await user("forget second confirm");
  assert.equal(store.load(file).profiles.second,undefined);
});

test("several attachments with ordinary symbols are not multiple invitations", () => {
  assert.ok(!inputProblem("AuthenticationServiceError canChangeProjectMemberRole"));
  assert.match(inputProblem("evk_" + key()), /one-time/);
  assert.match(inputProblem("evr-inv-" + "a".repeat(26) + " " + "B".repeat(26)), /one code/);
});

test("mixed transcript includes only the latest authorized suffix, including A to B to A", () => {
  const rows = ["a","b","unseen","copy","back"].map(turnId=>({turnId}));
  const state = {connKey:"A",turnAuth:{a:{connKey:"A"},b:{connKey:"B"},copy:{connKey:"A",denied:true},back:{connKey:"A"}}};
  assert.deepEqual(forCurrentConnection(rows,state,"A"),[rows.at(-1)]);
  assert.deepEqual(forCurrentConnection(rows,state,"B"),[]);
  assert.deepEqual(forCurrentConnection([...rows,{compactionId:"summary"}],state,"A"),[]);
});

test("changing the selected assistant invalidates an open switch before submission", async t => {
  const {file, read, env, user} = lab(t);
  const first = personal();
  const second = { ...personal(), subject: "Sam" };
  store.write(file, first);
  store.update(file, data => { data.profiles.second = second; });
  assert.equal(read().key, first.key);
  const request = loadConfig(env, { assistant: "codex", independent: true });
  const marker = reviewMarker(request);
  marker.start("request", Date.now() + 60000);
  try {
    assert.ok(marker.active("request"));
    await user("here second");
    assert.equal(read().key, second.key);
    assert.equal(request.isCurrent(), false);
    assert.equal(marker.active("request"), false);
    assert.equal(read("cursor").key, first.key);
  } finally { marker.clear("request"); }
});

test("a temporary browser endpoint change or unreadable application cannot discard or claim its proof", async t => {
  const { env, read, file } = lab(t);
  const { digest, keepApplication, resumeTracked } = await import("../codex/hooks/scripts/lib/pending-join.js");
  const { records } = await import("../codex/hooks/scripts/lib/application-store.js");
  const server = "https://project.example";
  const web = "https://login.example";
  Object.assign(env, { EVEROS_CLOUD_URL:server, EVEROS_CLOUD_WEB_URL:web });
  const config = read();
  keepApplication(config, { server, web, context:digest(key()), verifier:key(), project:true, project_id:"A" });
  const original = records(config);
  const review = { config, env, trigger:"status" };
  const noDelivery = () => assert.fail("A blocked application must not reach delivery");
  env.EVEROS_CLOUD_WEB_URL = "https://other.example";
  const [changed] = await resumeTracked(review, noDelivery);
  assert.equal(changed.status, "needs_confirmation");
  assert.deepEqual(records(config), original);
  env.EVEROS_CLOUD_WEB_URL = web;
  if (process.platform !== "win32") {
    const marker = file + ".codex.applications";
    fs.chmodSync(marker, 0o644);
    const [unreadable] = await resumeTracked(review, noDelivery);
    assert.equal(unreadable.status, "unverified");
    fs.chmodSync(marker, 0o600);
    assert.deepEqual(records(config), original);
  }
  let called = 0;
  const [restored] = await resumeTracked(review, (_cfg, row) => {
    assert.equal(row.verifier, original[0].verifier);
    called++;
    return { status:"pending_approval" };
  });
  assert.equal(restored.status, "pending_approval");
  assert.equal(called, 1);
});

test("a running older invitation handler can reload each installed membership entry", async () => {
  for (const host of Object.keys(hosts)) {
    const { reviewMembership } = await import("../" + host + "/hooks/scripts/lib/join-review.js");
    assert.equal(typeof reviewMembership, "function", host);
    const result = await reviewMembership({ config: personal(), target: "https://different.invalid",
      member: { id: "Alex" }, code: key(), fetchImpl: () => assert.fail("wrong target") });
    assert.equal(result.ok, false);
  }
});

test("an old project choice cannot approve another project, identity or new review requirement", async t => {
  const { reviewMembership } = await import("../codex/hooks/scripts/lib/join-review.js");
  const { file, env, read } = lab(t);
  const first = personal();
  fs.writeFileSync(file, JSON.stringify(first));
  for (const changed of [null, { project_id: "other" }, { project_name: "Other" },
      { require_approval: true }, { subject_id: "Other" }]) {
    const config = read();
    const project = { project_id: "initial", project_name: "EverAlgo", status: "available", require_approval: false };
    let asks = 0, submits = 0, previews = 0;
    const result = await reviewMembership({ config, target: first.url, member: { id: "Alex", name: "Alex" },
      code: key(), env, switchPrompt: ({ question }) => {
        asks++;
        assert.match(question, /EverAlgo/);
        return changed ? "here" : "cancel";
      },
      fetchImpl: async url => {
        const data = url.endsWith("/me") ? { subject: { id: "Alex" } } :
          url.endsWith("/preview") ? { ...project, ...(previews++ ? changed : {}) } : (submits++, {});
        return Response.json({ data });
      } });
    assert.equal(result.ok, false);
    assert.equal(asks, 1);
    assert.equal(previews, changed ? 2 : 1);
    assert.equal(submits, 0);
  }
});

test("a consumed invitation cannot prove that the previous member still has access", async t => {
  const { reviewMembership } = await import("../codex/hooks/scripts/lib/join-review.js");
  const { file, env, read } = lab(t);
  const first = personal();
  fs.writeFileSync(file, JSON.stringify(first));
  for (const allowed of [false, true]) {
    const result = await reviewMembership({ config: read(), target: first.url, member: { id: "Alex" },
      code: key(), env, fetchImpl: async url => {
        if (url.endsWith("/me")) return Response.json({ data: { subject: { id: "Alex" },
          projects: allowed ? [{ id: "everalgo", access: "member" }] : [] } });
        assert.ok(url.endsWith("/preview"));
        return Response.json({ data: { project_id: "everalgo", project_name: "EverAlgo",
          status: "joined", require_approval: false } });
      } });
    assert.equal(result.ok, allowed);
  }
});

test("an invalid local gateway cannot turn into an instance or disable an unrelated one", async () => {
  const { serviceFor } = await import("../codex/hooks/scripts/lib/service.js");
  for (const value of ["http://invalid.example", "http://invalid.example?query", "invalid.example"]) {
    const env = { EVEROS_CLOUD_URL: value };
    assert.equal(serviceFor({}, "http://invalid.example", env).route(false), null);
    assert.equal(serviceFor({}, "https://unrelated.example", env).route(false), "collab/invites/redeem");
  }
});

test("approval I/O releases the shared lock, coalesces triggers and cannot commit a stale reply", async t => {
  const { env, read, file } = lab(t);
  const { digest, keepApplication, resumeTracked } = await import("../codex/hooks/scripts/lib/pending-join.js");
  const { records } = await import("../codex/hooks/scripts/lib/application-store.js");
  const server = "https://project.example";
  const web = "https://login.example";
  Object.assign(env, {EVEROS_CLOUD_URL:server, EVEROS_CLOUD_WEB_URL:web});
  const config = read();
  const pending = {server, web, context:digest(key()), verifier:key(), project:true, project_id:"A"};
  keepApplication(config, pending);
  const options = {config, env, trigger:"status"};
  let calls = 0;
  let lockHeld;
  let writes = 0;
  const [answer] = await resumeTracked(options, async (_cfg, _row, _env, _fetch, _signal, _current, stage) => {
    calls++;
    stage(() => { writes++; });
    lockHeld = fs.existsSync(file + ".join-lock");
    if (!lockHeld) {
      await resumeTracked(options, () => { calls++; return {status:"pending_approval"}; });
      keepApplication(config, {...pending, request_id:"replacement"});
    }
    return {status:"joined", server, subject_id:"original", project_id:"A"};
  });
  assert.equal(lockHeld, false);
  assert.equal(calls, 1);
  assert.equal(writes, 0);
  assert.notEqual(answer?.status, "joined");
  assert.equal(records(config)[0].request_id, "replacement");
  assert.equal(fs.existsSync(file), false);
});

test("interrupted approval can resume but a changed identity cannot receive the grant", async t => {
  const { env, read, file } = lab(t);
  const { digest, keepApplication, resumeTracked } = await import("../codex/hooks/scripts/lib/pending-join.js");
  const { records } = await import("../codex/hooks/scripts/lib/application-store.js");
  const server = "https://project.example";
  const web = "https://login.example";
  Object.assign(env, {EVEROS_CLOUD_URL:server, EVEROS_CLOUD_WEB_URL:web});
  const config = read();
  keepApplication(config, {server, web, context:digest(key()), verifier:key(),
    project:true, project_id:"A", check_until:Date.now()-1});
  const original = records(config)[0];
  let writes = 0;
  let calls = 0;
  const next = personal();
  const [answer] = await resumeTracked({config, env, trigger:"status"},
    async (_cfg, _row, _env, _fetch, _signal, _current, stage) => {
      calls++;
      fs.writeFileSync(file, JSON.stringify(next));
      stage(() => { writes++; });
      return {status:"joined", server, subject_id:"old", project_id:"A"};
    });
  assert.equal(calls, 1);
  assert.equal(writes, 0);
  assert.equal(answer.status, "needs_confirmation");
  const retained = records(config)[0];
  assert.equal(retained.baseline, original.baseline);
  assert.equal(retained.check_until, undefined);
  assert.equal(read().key, next.key);
});
