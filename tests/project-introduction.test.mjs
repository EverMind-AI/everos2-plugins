import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../codex/hooks/scripts/lib/config.js";
import { readStateDetail, updateState } from "../codex/hooks/scripts/lib/state.js";
import { digest, hasIntroduction, rememberCompletion } from "../codex/hooks/scripts/lib/pending-join.js";
import { records } from "../codex/hooks/scripts/lib/application-api.js";
import { firstProjectRead, afterProjectRead, chooseRecording, joinOutcome, welcome } from "../codex/hooks/scripts/lib/onboarding-outcome.js";
import { handleInvitation } from "../codex/hooks/scripts/lib/handle-invitation.js";
import { projectIntroduction } from "../codex/hooks/scripts/lib/introduction.js";
import { runWorkspaceTool } from "../codex/hooks/scripts/lib/workspace.js";

const wiki = {
  project_id: "P", kind: "wiki_index", ref: "wiki:index.md",
  wiki_index: {project_id: "P", landing: {title: "Atlas", body: "A reference map of islands."}, pages: []},
};
const task = {id: "T1", project_id: "P", name: "Map the shoreline", status: "in_progress", updated_at: "2026-04-02T09:30:00Z"};
const board = {project_id: "P", section: "tasks", tasks: {items:[task]}};

async function lab(t, {session = "invitation", access = "member", invitation = false, approval = false, fresh = false, connectionRequest = false, space} = {}) {
  const home = mkdtempSync(join(tmpdir(), "everos-welcome-"));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const env = {HOME:home, EVEROS_AUTH__CLIENT_CONFIG:join(home, "client.json"), EVEROS_NO_BROWSER:"1"};
  const project = {id:"P", name:"Atlas", access};
  const me = {subject:{id:"person"}, projects:invitation ? [] : [project]};
  const scope = {outside_projects:false, project_modes:{}};
  const reads = [];
  const service = {me, scope, reads, space, checks:0, offers:0, mode:"ok", submits:0, approve:() => { me.projects = [project]; }};
  const receipt = {project_id:"P", project_name:"Atlas", subject_id:"person"};
  const server = createServer(async (req, res) => {
    if (service.space) res.setHeader("X-EverOS-Space-Id", service.space);
    const send = data => res.end(JSON.stringify({data}));
    if (req.url === "/api/v3/projects/P") {
      service.checks++;
      if (!service.detail) return res.writeHead(503).end();
      return send(service.detail);
    }
    if (req.url === "/api/v3/me") return send(me);
    if (req.url === "/api/v3/collab/projects/P/mcp" && req.method === "GET") return send({on:service.tools});
    if (req.url === "/api/v3/me/assistant-scope") return send(scope);
    if (req.url === "/api/v3/me/assistant-scope/prompt") return send({offer: ++service.offers === 1});
    if (req.url === "/api/v3/me/join-requests") return send({items:[]});
    if (req.url === "/api/v3/collab/invites/preview") return send({...receipt,
      ...(!req.headers.authorization && {subject_id:null, needs_name:true}), supports_application_status:true,
      require_approval:approval, status:me.projects.length ? "joined" : "available"});
    if (req.url === "/api/v3/collab/invites/redeem") {
      service.submits++;
      if (!approval) service.approve();
      return send({...receipt, ...(fresh ? {key:"fresh-test-credential"} : {key_reused:true}), request_id:"R",
        status:approval ? "pending_approval" : "joined"});
    }
    if (req.url === "/api/v3/collab/invites/status") return send({...receipt, request_id:"R",
      status:me.projects.length ? "joined" : "pending_approval"});
    if (req.url !== "/api/v3/collab/projects/P/welcome" || req.method !== "GET") return res.writeHead(404).end();
    reads.push(req.url);
    if (service.mode === "fail") return res.writeHead(503).end();
    if (service.mode === "processing") return send({project_id:"P", source_status:"processing", sources:[]});
    if (service.mode === "denied") return res.writeHead(403).end(JSON.stringify({error:{
      code:service.tools === false ? "project_tools_off" : "permission_denied",
    }}));
    service.beforeReply?.();
    return send({project_id:"P", source_status:service.empty ? "empty":"ready", sources:service.empty ? [] : service.sources ?? [
      {kind:"intro", title:"Atlas", ref:"wiki:index.md", text:wiki.wiki_index.landing.body},
      {kind:"activity", title:task.name, text:"Started mapping", ref:"task:T1", status:task.status, updated_at:task.updated_at},
    ]});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = "http://127.0.0.1:" + server.address().port;
  if (space) {
    env.EVEROS_CLOUD_URL = url;
    env.LANG = "zh_CN.UTF-8";
    writeFileSync(env.EVEROS_AUTH__CLIENT_CONFIG, JSON.stringify({
      default:"default", assistants:{codex:"default"},
      profiles:{default:{url, key:"isolated-credential", subject:"person", space_id:space}},
    }));
  } else if (fresh) env.EVEROS_URL = url;
  else writeFileSync(env.EVEROS_AUTH__CLIENT_CONFIG, JSON.stringify({url, key:"isolated-credential", subject:"person"}));
  const config = loadConfig(env);
  const row = {server:url, subject_id:"person", project_id:"P", connectionRequest, origin: digest(session), ...(space && {space_id:space})};
  if (!invitation) rememberCompletion(config, row);
  const status = async (sessionId, args = {purpose:"continue", project_id:"P"}) => {
    const response = await runWorkspaceTool("everos_status", args, {config:loadConfig(env), sessionId, env, cwd:home});
    assert.equal(response.ok, true, response.text);
    return JSON.parse(response.text);
  };
  const args = {code:"a".repeat(32), action:"join", expectedProject:"Atlas", name:"New Member"};
  const accept = (action = "join") => handleInvitation({...args, action}, {config:loadConfig(env), env, sessionId:session, cwd:home});
  return Object.assign(service, {config, row, env, status, accept, args});
}

test("Git excerpts are dated evidence, not verified membership or priority", async t => {
  const service = await lab(t);
  service.sources = [
    {kind:"intro", title:"Atlas", ref:"wiki:index.md", text:"Maps."},
    {kind:"document", title:"Git history", ref:"git:"+"a".repeat(40),
      text:"Lin · fix: align the coastline", updated_at:"2026-12-20T09:00:00Z"},
    {kind:"document", title:"Git history", ref:"git:"+"b".repeat(40),
      text:"Lin · feat: add tidal markers", updated_at:"2026-12-19T09:00:00Z"},
  ];
  const {welcome} = await service.status("invitation");
  assert.deepEqual(welcome.sources, service.sources);
  assert.match(welcome.introduction, /## 项目近期进展/);
  assert.doesNotMatch(welcome.introduction, /## 成员近期工作|## 项目当前重点/);
  assert.match(welcome.introduction, /## 近期贡献者（按 Git 署名）/);
  assert.match(welcome.introduction, /each contributor.*concrete change.*own commit/i);
  assert.match(welcome.introduction, /no identity disclaimer/i);
  assert.match(welcome.introduction, /Bullet limit: 1/);
  assert.doesNotMatch(welcome.introduction, /Lin|coastline/);
  assert.match(welcome.introduction, /never infer membership/i);
  assert.equal(service.reads.length, 1);
});

test("dated member activity remains distinct from Git bylines", async t => {
  const service = await lab(t);
  service.sources = [
    {kind:"activity", title:"Coastline", actor:"Sam", ref:"item:T1", text:"Mapped the coast", updated_at:"2026-12-21T09:00:00Z"},
    {kind:"document", title:"Git history", ref:"git:"+"b".repeat(40), text:"Lin · fix: align the coastline", updated_at:"2026-12-20T09:00:00Z"},
  ];
  const {welcome} = await service.status("invitation");
  assert.match(welcome.introduction, /## 成员近期工作/);
  assert.doesNotMatch(welcome.introduction, /## 近期贡献者/);
  assert.equal(service.reads.length, 1);
});

test("a related continuation supplies verified project sources and stops after a single delivery", async t => {
  const {status, reads, config, row} = await lab(t);
  const result = await status("invitation");
  assert.equal(result.welcome.source_status, "ready");
  assert.match(result.welcome.introduction, /\*\*.*\*\*/);
  assert.match(result.welcome.introduction, /## 项目简介.*## 项目当前重点.*## 成员近期工作/s);
  assert.match(result.welcome.introduction, /当前可见资料里没有可核实的成员近期工作记录。/);
  assert.equal(result.connection, "verified");
  assert.equal(result.hooks, undefined);
  assert.equal(result.automatic_memory, undefined);
  assert.doesNotMatch(result.message, /unassigned|not verified|settings|assignment|folder association/i);
  assert.equal((await status("invitation", {})).hooks, "not_verified");
  assert.deepEqual(result.welcome.sources, [
    {kind:"intro", title:"Atlas", ref:"wiki:index.md", text:"A reference map of islands."},
    {kind:"activity", title:task.name, text:"Started mapping", ref:"task:T1", status:"in_progress", updated_at:task.updated_at},
  ]);
  assert.equal(hasIntroduction(config, row), false);
  assert.equal((await status("invitation")).welcome, undefined);
  assert.deepEqual(reads, ["/api/v3/collab/projects/P/welcome"]);
});

test("progress and an unrelated conversation cannot spend a pending introduction", async t => {
  const s = await lab(t);
  for (const id of [undefined, "unknown", "default", "unrelated", "  ", "app/session", "a".repeat(257)]) {
    assert.equal((await s.status(id)).welcome, undefined);
  }
  assert.equal((await s.status("unrelated", {purpose:"continue"})).welcome, undefined);
  assert.equal((await s.status("invitation", {})).welcome, undefined);
  assert.equal((await s.status("invitation", {purpose:"status", project_id:"P"})).welcome, undefined);
  assert.ok(hasIntroduction(s.config, s.row));
  assert.equal(s.reads.length, 0);
  assert.equal(s.offers, 0);
});

test("retry on a later read reuses its result and never repeats history or private-memory offers", async t => {
  const s = await lab(t);
  s.mode = "fail";
  const first = (await s.status("invitation")).welcome;
  assert.equal(first.source_status, "unavailable");
  assert.ok(!first.history && !first.personal_memory);
  assert.ok(hasIntroduction(s.config, s.row));
  s.mode = "ok";
  s.reads.length = 0;
  const next = await afterProjectRead(s.config, "P", "direct", "board", board);
  assert.equal(next.source_status, "ready");
  assert.ok(!next.history && !next.personal_memory);
  assert.deepEqual(s.reads, ["/api/v3/collab/projects/P/welcome"]);
  assert.equal(s.offers, 0);
});

test("requested access is explicit, live, name-filtered and separate from the conversation", async t => {
  const s = await lab(t);
  const check = () => s.status("progress", {purpose:"status", project_id:"P"});
  const status = await check();
  assert.deepEqual(status.requested_project, {project_id:"P", project_name:"Atlas", access:"member"});
  assert.equal(status.session_project, undefined);
  assert.equal(status.welcome, undefined);
  assert.equal((await s.status("progress", {})).requested_project, undefined);
  assert.equal((await s.status("progress", {project_id:"Q"})).requested_project, undefined);
  s.me.projects[0].name = "isolated-credential";
  assert.equal((await check()).requested_project.project_name, "");
  s.me.projects[0].archived_at = "2026-12-22";
  assert.equal((await check()).requested_project, undefined);
  s.me.projects = [];
  assert.equal((await check()).requested_project, undefined);
  assert.equal(s.reads.length, 0);
  assert.equal(s.offers, 0);
});

test("a new membership with no prior hook state gets an introduction without changing the conversation", async t => {
  const s = await lab(t, {invitation:true});
  const current = () => readStateDetail(s.config.dataDir, "invitation");
  assert.ok(current().missing);
  assert.equal((await s.accept("inspect")).welcome, undefined);
  assert.equal(s.reads.length, 0);
  const result = await s.accept();
  assert.equal(result.data?.status, "joined", result.message);
  assert.equal(result.welcome?.source_status, "ready");
  assert.match(result.message, /wiki:index.md/);
  assert.equal(result.welcome?.sources[1].ref, "task:T1");
  assert.ok(!result.welcome.history && !result.welcome.personal_memory);
  assert.match(result.welcome.introduction, /项目简介.*项目当前重点.*成员近期工作/);
  assert.ok(current().missing);
  assert.equal((await s.accept()).welcome, undefined);
  assert.equal(s.offers, 0);
  assert.equal(s.submits, 1);
  assert.equal(s.reads.length, 1);
  assert.doesNotMatch(JSON.stringify(records(s.config)), /invitation|Atlas|shoreline|isolated-credential/);
});

test("approval can finish during a progress check without spending the invitation conversation's introduction", async t => {
  const s = await lab(t, {invitation:true, approval:true});
  const pending = await s.accept();
  assert.equal(pending.data?.status, "pending_approval", pending.message);
  assert.match(pending.message, /No need to report approval|无需回报审批结果/);
  const waiting = await s.status("invitation");
  assert.equal(waiting.welcome, undefined);
  assert.match(waiting.follow_up, /everos_status.*continue/);
  assert.equal((await s.status("unrelated", {})).follow_up, undefined);
  assert.equal(s.reads.length, 0);
  s.approve();
  assert.equal((await s.status("invitation", {})).welcome, undefined);
  assert.equal((await s.status("elsewhere")).welcome, undefined);
  assert.equal(s.reads.length, 0);
  assert.equal((await s.status("invitation", {purpose:"continue"})).welcome?.source_status, "ready");
  assert.equal(s.offers, 0);
  assert.equal(s.submits, 1);
});

test("a first-time person with no old config or hooks can get the introduction immediately", async t => {
  const s = await lab(t, {invitation:true, fresh:true});
  assert.ok(!s.config.key);
  const result = await s.accept();
  assert.equal(result.data?.status, "joined", result.message);
  assert.equal(result.welcome?.source_status, "ready", result.message);
  assert.equal(result.welcome.sources[1].ref, "task:T1");
  assert.equal((await s.status("invitation")).welcome, undefined);
  assert.equal(s.submits, 1);
});

test("an old receipt cannot prove the origin but still supports the first genuine project use", async t => {
  const s = await lab(t, {invitation:true});
  s.approve();
  rememberCompletion(s.config, {...s.row, origin:undefined});
  assert.equal((await s.status("invitation")).welcome, undefined);
  assert.equal(s.reads.length, 0);
  const hint = (me, project = "P") => firstProjectRead(s.config, me, "first-use", project, true);
  assert.equal(hint({...s.me, subject:{id:"unrelated"}}), "");
  assert.equal(hint({...s.me, projects:[]}), "");
  assert.equal(hint(s.me, "other"), "");
  assert.match(hint(s.me), /everos_read.*wiki:index.md/);
  assert.equal(s.reads.length, 0);
  const result = await afterProjectRead(s.config, "P", "first-use", "board", board);
  assert.equal(hint(s.me), "");
  assert.match(result.introduction, /no extra calls/);
  assert.equal(result.source_status, "ready");
  assert.equal((await s.status("invitation")).welcome, undefined);
  assert.equal(await afterProjectRead(s.config, "P", "later", "read", wiki), undefined);
});

test("two original applications do not imply a target when continuing", async t => {
  const s = await lab(t);
  s.me.projects.push({id:"Q", name:"Beta", access:"member"});
  const other = {...s.row, project_id:"Q"};
  rememberCompletion(s.config, other);
  assert.equal((await s.status("invitation", {purpose:"continue"})).welcome, undefined);
  assert.equal(s.reads.length, 0);
  assert.equal((await s.status("invitation")).welcome.source_status, "ready");
  assert.ok(hasIntroduction(s.config, other));
});

for (const approval of [false, true]) {
  test("membership only never enables an introduction, approval=" + approval, async t => {
    const s = await lab(t, {invitation:true, approval});
    const result = await s.accept("join_only");
    assert.equal(result.data?.status, approval ? "pending_approval" : "joined", result.message);
    s.approve();
    assert.equal((await s.status("invitation")).welcome, undefined);
    assert.equal(await afterProjectRead(s.config, "P", "elsewhere", "read", wiki), undefined);
    assert.equal(s.reads.length, 0);
    assert.equal(s.offers, 0);
  });
}

test("no prior conversation or different record, project or target cannot authorize an introduction", async t => {
  const s = await lab(t);
  for (const patch of [{upload:false}, {autoPaused:true}, {destination:"personal"}, {targetPaused:true},
    {project:{id:"other"}}, {boundProject:{id:"other"}}, {initialProject:"other"}]) {
    const id = "thread-" + Object.keys(patch)[0];
    updateState(s.config.dataDir, id, patch);
    assert.equal(await afterProjectRead(s.config, "P", id, "board", board), undefined);
  }
  for (const data of [{server:"https://elsewhere.example"}, {subject_id:"other"}, {space_id:"S"}, {project_id:"Q"}]) {
    const result = await joinOutcome({ok:true, data:{status:"joined", project_id:"P", ...data}, message:"joined"},
      {env:s.env, action:"join", sessionId:"invitation"});
    assert.equal(result.welcome, undefined);
  }
  assert.deepEqual(await welcome(s.config, {...s.me, subject:{id:"new"}}, s.scope, "P", "invitation"), {});
  assert.equal(s.reads.length, 0);
  assert.ok(hasIntroduction(s.config, s.row));
});

test("identity, project membership and conversation must still be valid at delivery", async t => {
  const s = await lab(t);
  const [project] = s.me.projects;
  s.me.projects = [];
  assert.equal((await s.status("invitation")).welcome, undefined);
  s.me.projects = [{...project, archived_at:"2026-04-01"}];
  assert.equal((await s.status("invitation")).welcome, undefined);
  assert.equal(s.reads.length, 0);
  s.me.projects = [project];
  s.beforeReply = () => updateState(s.config.dataDir, "invitation", {upload:false});
  assert.equal((await s.status("invitation")).welcome, undefined);
  assert.equal(s.offers, 0);
  assert.ok(hasIntroduction(s.config, s.row));
});

test("disabled project tools withhold the history offer, without consuming the introduction", async t => {
  const s = await lab(t);
  s.mode = "denied";
  const unverified = (await s.status("invitation")).welcome;
  assert.equal(unverified.source_status, "denied");
  assert.ok(!unverified.history);
  s.tools = false;
  const disabled = (await s.status("invitation")).welcome;
  assert.equal(disabled.source_status, "tools_off");
  assert.deepEqual(disabled.sources, []);
  assert.ok(!disabled.history);
  assert.ok(!(await s.status("invitation")).welcome?.history);
  s.tools = true;
  s.mode = "ok";
  const later = (await s.status("invitation")).welcome;
  assert.equal(later.source_status, "ready");
  assert.ok(later.sources.length && !later.history);
});

for (const [access, mode] of [["viewer"], ["member", "readonly"], ["member", "off"]]) {
  test(`disabled tools do not allow history for ${mode ?? access}`, async t => {
    const s = await lab(t, {access});
    s.mode = "denied";
    s.tools = false;
    if (mode) s.scope.project_modes.P = mode;
    const result = (await s.status("invitation")).welcome;
    assert.equal(result.source_status, "tools_off");
    assert.ok(!result.history);
  });
}

test("a refused request suppresses sources and all offers, a genuine viewer never gets history", async t => {
  const s = await lab(t, {access:"viewer"});
  s.mode = "denied";
  const denied = (await s.status("invitation")).welcome;
  assert.equal(denied.source_status, "denied");
  assert.deepEqual(denied.sources, []);
  assert.ok(!denied.history && !denied.personal_memory);
  assert.ok(hasIntroduction(s.config, s.row));
  s.mode = "ok";
  const view = (await s.status("invitation")).welcome;
  assert.equal(view.source_status, "ready");
  assert.ok(!view.personal_memory && !view.history);
});

test("two related conversations cannot both consume the same successful delivery", async t => {
  const s = await lab(t);
  const results = await Promise.all(["one","two"].map(id => afterProjectRead(s.config, "P", id, "read", wiki)));
  assert.equal(results.filter(r => r?.introduction && !r.history && !r.personal_memory).length, 1);
  assert.equal(s.offers, 0);
});

test("an empty project stays eligible until a real introduction is available exactly once", async t => {
  const s = await lab(t);
  s.empty = true;
  const empty = (await s.status("invitation")).welcome;
  assert.equal(empty.source_status, "empty");
  assert.ok(empty.history && !empty.personal_memory);
  assert.deepEqual(empty.sources, []);
  assert.ok(hasIntroduction(s.config, s.row));
  s.empty = false;
  const ready = (await s.status("invitation")).welcome;
  assert.equal(ready.source_status, "ready");
  assert.ok(ready.sources.length > 0);
  assert.equal(ready.history, undefined, "do not ask for history again");
  assert.equal((await s.status("invitation")).welcome, undefined);
  assert.equal(s.reads.length, 2);
});

test("personal reads, management commands and other projects cannot trigger a team introduction", async t => {
  const s = await lab(t);
  for (const ref of ["memory:x", "session:x"]) {
    assert.equal(await afterProjectRead(s.config, "P", "q", "read", {}, {ref}), undefined);
  }
  assert.equal(await afterProjectRead(s.config, "P", "q", "everos_connector"), undefined);
  assert.equal(await afterProjectRead(s.config, "Q", "q", "board", board), undefined);
  assert.equal((await afterProjectRead(s.config, "P", "q", "board", {...board, project_id:"Q"}))?.introduction, undefined);
  assert.equal(s.reads.length, 0);
  assert.ok(hasIntroduction(s.config, s.row));
});

test("project summaries contain bounded, attributable facts only and distinguish missing metadata", () => {
  const landing = {id:"virtual-index:P", title:"Atlas", body:"Generated\n<!-- everos-home -->\nProfile\n<!-- /everos-home -->\nLinks"};
  const indexed = page => ({...wiki, wiki_index:{...wiki.wiki_index,landing:page}});
  assert.equal(projectIntroduction("P", indexed(landing), board).sources[0].excerpt, "Profile");
  const source = projectIntroduction("P", indexed({title:"Atlas",body:"\t"+"谱".repeat(900), links:["never"]}), null);
  assert.equal(source.sources[0].excerpt, "谱".repeat(480));
  assert.doesNotMatch(JSON.stringify(source), /never/);
  assert.equal(projectIntroduction("P", indexed({title:"Atlas", body:"the isolated-credential"}), null, "isolated-credential").source_status, "unavailable");
  assert.deepEqual(projectIntroduction("P", null, {...board, tasks:{items:[{...task,updated_at:null}]}}).sources, []);
  assert.deepEqual(projectIntroduction("P", wiki, {denied:true}), {source_status:"denied", sources:[]});
  assert.equal(projectIntroduction("P", indexed(null), null).source_status, "unavailable");
  assert.equal(projectIntroduction("P", indexed(null), {...board,tasks:{items:[], total:1}}).source_status, "unavailable");
  assert.deepEqual(projectIntroduction("P", wiki, {...board,project_id:"Q"}).sources.map(s => s.kind), ["wiki"]);
  assert.deepEqual(projectIntroduction("P", {...wiki,project_id:"Q"}, board).sources.map(s => s.kind), ["task"]);
});

test("an unanswered private choice neither changes a setting nor sends the person elsewhere", async t => {
  const s = await lab(t);
  for (const choice of ["timed_out", "busy", undefined, "cancel", "browser"]) {
    const result = await chooseRecording({setting:"outside_projects"}, s.config, async () => choice);
    assert.equal(result.ok, choice === "cancel" || choice === "browser", result.text);
    assert.equal(result.text.includes("choose personally"), choice === "browser");
  }
});

// Exercise the packaged stdio adapters, including clients that render only
// structuredContent. This checks delivery to the host, not the user's reply.
async function packagedJoin(host, service, session) {
  const file = fileURLToPath(new URL("../" + host + "/mcp.js", import.meta.url));
  const child = spawn(process.execPath, [file], {cwd:service.env.HOME, env:service.env, timeout:10000});
  const closed = once(child, "close");
  let stdout = "";
  child.stdout.on("data", bytes => { stdout += bytes; });
  const _meta = host === "codex" ? {"x-codex-turn-metadata":{thread_id:session}} : {"claudecode/sessionId":session};
  child.stdin.end(JSON.stringify({jsonrpc:"2.0", id:1, method:"tools/call",
    params:{name:"everos_join", arguments:service.args, _meta}}) + "\n");
  assert.equal((await closed)[0], 0);
  const reply = stdout.trim().split("\n").map(line => JSON.parse(line)).find(row => row.id === 1);
  assert.equal(reply?.result?.isError, false);
  return reply.result;
}

for (const host of ["codex","claude-code"]) {
  test(host + " sees the same project facts on join and the other host cannot retrigger an offer", async t => {
    const s = await lab(t, {invitation:true});
    const answer = await packagedJoin(host, s, "new-thread");
    assert.match(answer.content[0].text, /A reference map of islands/);
    if (host === "codex") {
      assert.equal(answer.structuredContent.welcome.sources[1].ref, "task:T1");
      assert.equal(answer.structuredContent.setup.assistant, "verified");
    }
    else assert.equal(answer.structuredContent, undefined);
    const replay = await packagedJoin(host === "codex" ? "claude-code" : "codex", s, "another-thread");
    assert.doesNotMatch(JSON.stringify(replay), /reference map|project_history|source_status|personal_memory/);
    assert.equal(s.reads.length, 1);
    assert.equal(s.submits, 1);
    assert.equal(s.offers, 0);
  });
}

for (const mode of ["readonly", "off", "unknown"]) {
  test("invitation does not offer a history scan in " + mode + " mode", async t => {
    const s = await lab(t, {invitation:true});
    s.scope.project_modes.P = mode;
    const result = await s.accept();
    assert.equal(result.data.status, "joined");
    assert.equal(result.welcome?.source_status, "ready");
    assert.equal(result.welcome.history, undefined);
    assert.equal(s.submits, 1);
  });
}

test("joined from a matching Git checkout reports the new-chat location without moving this chat", async t => {
  const s = await lab(t, {invitation:true, fresh:true});
  const cwd = s.env.HOME;
  execFileSync("git", ["init","-q"], {cwd});
  execFileSync("git", ["remote","add","origin","git@example.invalid:team/bank.git"], {cwd});
  s.detail = {id:"P", anchors:[{kind:"git_remote", value:"https://example.invalid/team/bank"}]};
  assert.equal((await s.accept("inspect")).setup, undefined);
  assert.equal(s.checks, 0);
  const result = await s.accept();
  assert.equal(result.setup.folder, "linked");
  assert.equal(result.setup.conversation, "unassigned");
  assert.equal(result.setup.project_mode, "collab");
  assert.equal(result.setup.assistant, "verified");
  assert.match(result.message, /new chat|新对话/i);
  assert.doesNotMatch(JSON.stringify(result.setup), /example.invalid|everos-welcome|test-credential/);
  assert.ok(readStateDetail(s.config.dataDir, "invitation").missing);
  assert.equal((await s.accept()).setup, undefined);
  assert.equal(s.checks, 1);
});

for (const [kind, anchors, expected] of [
  ["unconfigured", [], "no_links"],
  ["elsewhere", [{kind:"path", value:"/some/other/folder"}], "not_linked"],
  ["failed", null, "unknown"],
]) {
  test("folder " + kind + " does not invalidate project access or change chat assignment", async t => {
    const s = await lab(t, {invitation:true});
    if (anchors) s.detail = {id:"P", anchors};
    const result = await s.accept();
    assert.equal(result.setup.folder, expected);
    if (expected === "no_links") assert.equal(result.welcome.history, undefined);
    assert.equal(result.data.status, "joined");
    assert.equal(result.welcome.source_status, "ready");
    assert.equal(s.submits, 1);
  });
}

test("resume only the approved original invitation and report the linked non-Git folder", async t => {
  const s = await lab(t, {invitation:true, approval:true});
  s.detail = {id:"P", anchors:[{kind:"path",value:realpathSync(s.env.HOME)}]};
  assert.equal((await s.accept()).setup, undefined);
  s.approve();
  assert.equal((await s.status("invitation", {})).setup, undefined);
  assert.equal((await s.status("unrelated")).setup, undefined);
  assert.equal(s.checks, 0);
  const result = await s.status("invitation");
  assert.equal(result.setup.folder, "linked");
  assert.equal(result.setup.membership, "joined");
  assert.equal(result.welcome.history, undefined);
  assert.equal(s.submits, 1);
  assert.equal(s.checks, 1);
});

test("a chat already assigned elsewhere keeps its destination, with no welcome or history", async t => {
  const s = await lab(t, {invitation:true});
  updateState(s.config.dataDir, "invitation", {destination:"project", boundProject:{id:"Q"}});
  const before = readStateDetail(s.config.dataDir, "invitation");
  const result = await s.accept();
  assert.equal(result.setup.conversation, "other_project");
  assert.equal(result.welcome, undefined);
  assert.deepEqual(readStateDetail(s.config.dataDir, "invitation"), before);
  assert.equal(s.reads.length, 0);
});

test("an existing personal conversation is not treated as the invited project", async t => {
  const s = await lab(t, {invitation:true});
  updateState(s.config.dataDir, "invitation", {project:null, initialProject:null, wrote:true});
  const result = await s.accept();
  assert.equal(result.setup.conversation, "personal");
  assert.equal(result.welcome, undefined);
  assert.equal(s.checks, 0);
  assert.equal(s.reads.length, 0);
});

test("Cloud approval continuation verifies the space before reporting a folder match", async t => {
  const space = "11111111-1111-4111-8111-111111111111";
  const s = await lab(t, {space});
  s.detail = {id:"P", anchors:[{kind:"path", value:realpathSync(s.env.HOME)}]};
  s.space = "22222222-2222-4222-8222-222222222222";
  const wrong = await runWorkspaceTool("everos_status", {purpose:"continue", project_id:"P"},
    {config:loadConfig(s.env), sessionId:"invitation", cwd:s.env.HOME, env:s.env});
  assert.equal(JSON.parse(wrong.text).setup, undefined);
  assert.equal(s.checks, 0);
  assert.equal(s.reads.length, 0);
  s.space = space;
  const correct = await s.status("invitation");
  assert.equal(correct.setup.folder, "linked");
  assert.match(correct.message, /当前目录已关联/);
  assert.equal(correct.welcome.history, undefined);
  assert.equal(s.checks, 1);
});

test("in-flight sources do not ask the new member to supply history or consume the welcome", async t => {
  const s = await lab(t);
  s.mode = "processing";
  const result = await s.status("invitation");
  assert.equal(result.welcome.source_status, "processing");
  assert.equal(result.welcome.history, undefined);
  assert.ok(hasIntroduction(s.config, s.row));
  s.mode = "ok";
  assert.equal((await s.status("invitation")).welcome.source_status, "ready");
});

test("joining as viewer and connecting an existing project give accurate opening lines", async t => {
  const viewer = await lab(t, {access:"viewer"});
  const note = (await viewer.status("invitation")).welcome;
  assert.match(note.introduction, /只读/);
  assert.match(note.introduction, /已连接/);
  assert.match(note.introduction, /only.*actual blocker/i);
  const owner = await lab(t, {access:"admin", connectionRequest:true});
  const response = await owner.status("invitation");
  assert.match(response.welcome.introduction, /已连接/);
  assert.doesNotMatch(JSON.stringify(response), /已加入/);
});

test("a verified space invitation confirms membership only in its own chat", async t => {
  const s = await lab(t, {space:"S", session:"other"});
  rememberCompletion(s.config, {...s.row, project_id:undefined, origin:digest("joining")});
  const result = await s.status("joining", {purpose:"continue"});
  assert.equal(result.space_action, "joined");
  assert.equal((await s.status("foreign", {purpose:"continue"})).space_action, undefined);
  assert.equal(s.reads.length, 0);
});

test("a just-approved application is resumable once on a fresh neutral startup without changing recording", async t => {
  const { approvedContinuation } = await import("../codex/hooks/scripts/lib/onboarding-outcome.js");
  const s = await lab(t);
  s.detail = {id:"P", anchors:[]};
  const grant = {...s.row, status:"joined"};
  const allow = (session, grants=[grant]) => approvedContinuation(s.config, grants, session, s.env.HOME);
  assert.equal(await allow("confused", [grant, grant]), false);
  assert.equal(await allow("wrong", [{...grant,subject_id:"wrong"}]), false);
  for (const [id, state] of [["private",{destination:"personal"}], ["other",{boundProject:{id:"Q"}}], ["paused",{autoPaused:true}]]) {
    updateState(s.config.dataDir, id, state);
    assert.equal(await allow(id), false);
  }
  assert.equal(await approvedContinuation(s.config, [grant], "unverified", undefined), false);
  const payload = await allow("next");
  assert.equal(payload.source_status, "ready");
  assert.equal(s.reads.length, 1);
  assert.equal((await s.status("foreign")).welcome, undefined);
  assert.equal((await s.status("next", {purpose:"continue"})).welcome, undefined);
  assert.equal(readStateDetail(s.config.dataDir, "next").state.boundProject, undefined);
  assert.equal((await s.status("invitation")).welcome, undefined);
  assert.equal(await allow("later"), false);
});

test("compact setup keeps verified sources and project evidence once without the diagnostic payload", async t => {
  const {status} = await lab(t);
  const args = {view:"onboarding",purpose:"continue",language:"zh",project_id:"P"};
  const result = await status("invitation",args);
  assert.equal(result.welcome.source_status,"ready");
  assert.ok(result.welcome.sources.length);
  assert.equal(result.requested_project.project_id,"P");
  assert.equal(result.automatic_memory,undefined);
  assert.equal(result.hooks,undefined);
  assert.equal((await status("invitation",args)).welcome,undefined);
});
