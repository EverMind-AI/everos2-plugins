import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { adapters } from "../adapters/hosts/history/transcripts.mjs";
import { stamp } from "../adapters/hosts/history/catalog.mjs";
import { readSnapshot } from "../adapters/hosts/history/readers.mjs";
import { resolveLineage } from "../core/history/import/lineage.mjs";
import { belongsToProject } from "../core/history/import/project-scope.mjs";
import { taskContext } from "../core/history/import/tasks.mjs";
import { sessionBinding } from "../core/memory/session-policy.js";
import { resolveAnchors } from "../core/project/anchors.js";
import { inspectDirectory } from "../core/project/workspace-evidence.mjs";
import { blocksReplay, parseHistoryCommand } from "../core/tools/command-input.js";
import { connectionKey, pruneState, readStateDetail, statePath, updateState } from "../infra/state.js";
import { records } from "../pi/hooks/scripts/lib/application-store.js";
import { loadConfig } from "../pi/hooks/scripts/lib/config.js";
import { executeNativeTool } from "../pi/hooks/scripts/lib/native-tools.js";
import { welcome } from "../pi/hooks/scripts/lib/onboarding-outcome.js";
import { baseline, digest, hasIntroduction, keepApplication, rememberCompletion } from "../pi/hooks/scripts/lib/pending-join.js";
import { choicesFor } from "../pi/hooks/scripts/lib/profile-menu.js";
import { manageProfiles } from "../pi/hooks/scripts/lib/profiles.js";

function home(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "everos-guard-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("privacy controls survive a reinstall before either history preview or replay", async t => {
  const cwd = home(t);
  const item = { host: "claude-code", file: path.join(cwd,"test.jsonl"), id: "missing-ledger", cwd };
  for (const control of ["/everos:off", "/everos:pause", "pause recording", "暂停记录"]) {
    assert.ok(["pause", "off"].includes(parseHistoryCommand(control)?.name));
    assert.equal(blocksReplay(control), true);
    const rows = [control, "A private interval", "resume recording"].map((content, i) => ({
      cwd, sessionId: item.id, promptSource: "typed", uuid: "row-" + i, promptId: "prompt-" + i,
      timestamp: new Date(1780123456000 + i * 1000).toISOString(), type: "user", message: { role: "user", content },
    }));
    fs.writeFileSync(item.file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    item.stamp = stamp(item);
    assert.equal(await readSnapshot(item, cwd, adapters[item.host].transcript), null, control);
  }
});

test("an unsupported reader or missing checkout is not an unbound conversation", async t => {
  const absent = path.join(home(t), "missing");
  assert.ok(!resolveAnchors(absent).includes("path=" + absent));
  assert.equal(inspectDirectory(absent, []).readable, false);
  for (const host of ["unregistered", "toString"]) {
    assert.throws(() => taskContext(host, {}), /Unknown initiating plugin host/);
    await assert.rejects(readSnapshot({ host, file: absent }), /unavailable/);
  }
});

test("session identity and scope cannot expire with ordinary cached data", t => {
  const dir = home(t);
  const original = connectionKey({ url: "https://first.invalid", subject: "alice", key: "first" });
  const next = connectionKey({ url: "https://next.invalid", subject: "alice", key: "next" });
  const past = new Date(Date.now() - 31 * 86400000);
  for (const [id, facts] of [
    ["auto", { initialProject: "p", project: { id: "p" }, autoConfirmed: true }],
    ["manual", { destination: "project", boundProject: { id: "p" } }],
    ["personal", { initialProject: null, project: null, personalCheck: "verified", autoConfirmed: true }],
  ]) {
    updateState(dir, id, { connKey: original, wrote: true, ...facts });
    fs.utimesSync(statePath(dir, id), past, past);
    pruneState(dir);
    const record = readStateDetail(dir, id);
    assert.ok(record.ok && !record.missing, id);
    assert.equal(sessionBinding(record.state, next), "pause", id);
  }
});

test("a repository match cannot reassign an explicitly personal, mixed or paused history", () => {
  const checkout = () => ({ readable: true, matches: [{ id: "p", anchors: [{ kind: "git_remote" }] }] });
  for (const state of [{project:null}, {initialProject:null,project:null}, {destination:"personal",project:null}]) {
    assert.equal(belongsToProject({cwd:"/work"}, state, "p", checkout), false);
  }
  const start = { id:"base", initialProject:"p", sameConnection:true, uploading:true };
  const last = { id:"tip", sameConnection:true, uploading:true };
  const chain = change => resolveLineage("tip", ["base","tip"], [start,{...last,...change}], true);
  assert.equal(chain({}).bound.project.id, "p");
  for (const change of [{initialProject:null}, {initialProject:"q"}, {privateGap:true},
    {destination:"personal"}, {sameConnection:false}, {uploading:false}]) {
    assert.ok(chain(change).blocked);
  }
});

test("an invalid status request is read-only even with a legacy installation", async t => {
  const dir = home(t);
  const env = { HOME: dir };
  const file = path.join(dir,".config","everos2","client.json");
  const legacy = path.join(path.dirname(file),"assistants","pi","client.json");
  fs.mkdirSync(path.dirname(legacy), { recursive:true });
  fs.writeFileSync(legacy, JSON.stringify({ url:"https://test.invalid", key:"dummy", subject:"alice" }));
  assert.equal(loadConfig(env, {readOnly:true}).clientConfig, legacy);
  const result = await executeNativeTool("everos_status", {purpose:"invalid"}, {hostSessionId:"test", env});
  assert.equal(result.ok, false);
  assert.match(result.text, /Invalid status request/);
  assert.doesNotMatch(result.text, /upload is on/);
  assert.ok(!fs.existsSync(file) && !fs.existsSync(file + ".approvals/pi"));
});

test("a pinned assistant retains pending and completed requests across cancellation and changes elsewhere", async t => {
  const dir = home(t);
  const env = { HOME:dir, EVEROS_AUTH__CLIENT_CONFIG:path.join(dir,"client.json") };
  const url = "https://primary.invalid";
  const profiles = Object.fromEntries(["A","B","C"].map(id => [id, {url,key:"test-"+id,subject:"user-"+id}]));
  function select(name) {
    fs.writeFileSync(env.EVEROS_AUTH__CLIENT_CONFIG, JSON.stringify({profiles,
      default:name, current:name, assistants:{pi:"A"}}));
    return loadConfig(env,{readOnly:true});
  }
  const a = select("B");
  const row = { server:url, subject_id:a.subject, project_id:"p" };
  keepApplication(a, {context:digest("isolated"),...row});
  const b = select("C");
  assert.equal(a.profile, "A");
  assert.equal(baseline(a), baseline(b));
  assert.equal(records(b).length, 1);
  rememberCompletion(b, row);
  assert.ok(hasIntroduction(b, row));
  const me = {subject:{id:b.subject}, projects:[{id:"p",name:"Project",access:"member"}]};
  const intro = await welcome(b, me, {outside_projects:true,project_modes:{}}, "p", undefined);
  assert.ok(!intro.history && hasIntroduction(b, row));
  const before = records(b);
  assert.ok(before.some(item => item.completed) && before.some(item => !item.completed));
  await manageProfiles("cancel", b, env);
  assert.deepEqual(records(b), before);
  const c = select("B");
  const menu = choicesFor(c,env);
  const preview = await manageProfiles("remove C", c, env);
  assert.ok(preview.includes(url));
  profiles.C = {url:"https://replacement.invalid",subject:"replacement",key:"test-replaced"};
  const updated = select("B");
  const index = menu.rows.findIndex(item => item.name === "C" && item.action === "forget");
  assert.notEqual(index,-1);
  assert.equal((await menu.apply(index)).ok, false);
  await manageProfiles("forget C confirm", updated, env);
  assert.deepEqual(JSON.parse(fs.readFileSync(env.EVEROS_AUTH__CLIENT_CONFIG)).profiles.C, profiles.C);
});
