import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../codex/hooks/scripts/lib/config.js";
import { createClient } from "../codex/hooks/scripts/lib/everos.js";
import { joinOutcome } from "../codex/hooks/scripts/lib/onboarding-outcome.js";
import { browserStatus } from "../codex/hooks/scripts/lib/browser-claim.js";
import { applicationNotice, baseline } from "../codex/hooks/scripts/lib/pending-join.js";
import { claimTargetMatches } from "../codex/hooks/scripts/lib/pairing.js";
import { addMessages } from "../codex/hooks/scripts/lib/session.js";
import { connectionKey, readState, sessionIdFor, updateState } from "../codex/hooks/scripts/lib/state.js";
import { runWorkspaceTool } from "../codex/hooks/scripts/lib/workspace.js";

function isolatedHome(t) {
  const home = mkdtempSync(join(tmpdir(), "everos-outcome-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("only continuing the same chat waits for a browser result already in flight", async t => {
  const { pairingPath, savePrivate } = await import("../codex/hooks/scripts/lib/application-store.js");
  const { sessionOrigin } = await import("../codex/hooks/scripts/lib/pending-join.js");
  const env = { HOME: isolatedHome(t), EVEROS_NO_BROWSER: "1" };
  const config = loadConfig(env);
  const path = pairingPath(config);
  mkdirSync(join(env.HOME, ".config", "everos2"), { recursive: true });
  const marker = { baseline: baseline(config), until: Date.now() + 10000 };
  savePrivate(path, { ...marker, origin: sessionOrigin("origin"), verifier: "test", pid: process.pid });
  const status = async (sessionId, purpose) => JSON.parse((await runWorkspaceTool("everos_status",
    { purpose }, { config, env, sessionId })).text);
  assert.equal((await status("origin", "status")).stage, "awaiting_confirmation");
  assert.equal((await status("other", "continue")).stage, "awaiting_confirmation");
  // No real invitation or account. A different identity must still require an explicit choice.
  // Reading the consent page can take several claim intervals.
  const write = setTimeout(() => savePrivate(path, { ...marker, failure: "select" }), 1800);
  t.after(() => clearTimeout(write));
  const result = await status("origin", "continue");
  assert.equal(result.connection, "needs_confirmation");
  assert.equal(result.welcome, undefined);
});

test("a private verification page is not an application and a browser may be unavailable", async () => {
  const reviewUrl = "http://127.0.0.1:9000/plugins/join#pair=codex." + "c".repeat(64);
  for (const data of [undefined, { status: "awaiting_confirmation", target_verified: false }]) {
    const review = await joinOutcome({ ok: true, pending: true, reviewUrl, message: "Verify\n" + reviewUrl, data },
      { env: { EVEROS_NO_BROWSER: "1" } });
    assert.equal(review.data.status, "awaiting_confirmation");
    assert.equal(review.data.submitted, false);
    assert.equal(review.data.browser_requested, false);
    assert.equal(review.data.session_recording, "not_verified");
    assert.doesNotMatch(review.message, /everos_join|tool result|展开|automatic saving|will sync/i);
    assert.equal(review.message.split(reviewUrl).length, 2);
    assert.match(review.message, /Confirm connection/i);
    assert.match(review.message, /everos_status/);
  }
  const state = browserStatus({}, { verifier: "local", baseline: baseline({}), until: Date.now() + 60000 }, true);
  assert.equal(state.stage, "awaiting_confirmation");
  for (const line of [state.next, ...[true, false].map(zh => applicationNotice([{status:"awaiting_confirmation"}], zh))]) {
    assert.match(line, /EverOS/);
    assert.doesNotMatch(line, /everos_join|tool result|工具结果|#pair=|will sync/i);
  }
  const plain = await joinOutcome({ ok: true, pending: true, reviewUrl, message: "Web only",
    data: { status: "web_only" } }, { env: { EVEROS_NO_BROWSER: "1" } });
  assert.equal(plain.data.status, "web_only");
  assert.ok(!plain.message.includes(reviewUrl));
  assert.equal(applicationNotice([{status:"joined"}], true), "");
  assert.match(applicationNotice([{status:"pending_approval"}], true), /等待管理员审批/);
  assert.match(applicationNotice([{status:"rejected"}], true), /未获批准/);
  assert.match(applicationNotice([{status:"unverified"}], false), /without reapplying/);
});

test("a project claim without an application ID still requires a project and cannot authorize another target", () => {
  assert.equal(claimTargetMatches({project:true},{}),false);
  assert.equal(claimTargetMatches({project:true},{project_id:"  "}),false);
  assert.equal(claimTargetMatches({project:true},{project_id:"P"}),true);
  assert.equal(claimTargetMatches({project_id:"A"},{project_id:"B"}),false);
  assert.equal(claimTargetMatches({project:false},{project_id:"P"}),false);
  assert.equal(claimTargetMatches({project:false},{}),true);
  assert.equal(claimTargetMatches({project:false},{project_id:null}),true);
  assert.equal(claimTargetMatches({project:false},{project_id:""}),false);
});

test("an import progress update may use legacy PATCH only after an explicit 405", async () => {
  for (const code of [200, 401, 403, 404, 405, 409, 429, 500, 0, "abort"]) {
    const methods = [];
    const controller = new AbortController();
    const client = createClient({ url:"http://127.0.0.1", key:"unit-identity", fetchImpl: async (url, init) => {
      methods.push(init.method);
      assert.equal(new URL(url).pathname, "/api/v3/imports/a%2Fb");
      if (!code) throw new Error("disconnected after sending");
      if (code === "abort") controller.abort();
      const status = init.method === "PATCH" ? 200 : code === "abort" ? 405 : code;
      return Response.json(status === 200 ? {data:{saved:true}} : {error:{code:"rejected"}}, {status});
    } });
    const call = client.updateImport("a/b", {action:"heartbeat"}, controller.signal);
    if ([200,405].includes(code)) assert.ok((await call).saved);
    else await assert.rejects(call);
    assert.deepEqual(methods, code === 405 ? ["POST","PATCH"] : ["POST"]);
  }
});

test("manual writes and recall attempts are not automatic-memory evidence", async t => {
  const env = { HOME:isolatedHome(t), EVEROS_URL:"http://127.0.0.1:9000", EVEROS_KEY:"unit-credential" };
  const config = { ...loadConfig(env), fetchImpl:async url => {
    const data = url.endsWith("/me") ? {subject:{id:"test"}, projects:[]} :
      url.endsWith("/assistant-scope") ? {outside_projects:false, project_modes:{}} : {items:[]};
    return Response.json({data});
  } };
  const sessionId = "one";
  async function check(patch, capture, recall, canLookUp = true, connection = "verified") {
    updateState(config.dataDir, sessionId, patch);
    const out = await runWorkspaceTool("everos_status", {}, {config,env,sessionId});
    const data = JSON.parse(out.text);
    assert.equal(data.connection,connection);
    assert.equal(data.capture,capture);
    assert.equal(data.recall,recall);
    if (canLookUp) assert.match(data.project_reads, /everos_connector.*No conversation assignment/);
    else assert.equal(data.project_reads, undefined);
  }
  await check({connKey:connectionKey(config), recalls:3, wrote:true},"not_verified","not_verified");
  await check({captured:true},"observed_in_session","not_verified");
  await check({recalled:true},"observed_in_session","observed_in_session");
  await check({connKey:connectionKey({...config, subject:"other",key:"changed"})},"paused","paused",false,"target_paused");
  await check({connKey:connectionKey(config), autoPaused:true},"paused","paused");
  await check({autoPaused:false, initialProject:"lost-access"},"paused","paused");
  await check({initialProject:null},"paused","paused");
  await check({connKey:connectionKey(config), upload:false},"paused","paused",true,"verified");
  await check({upload:true,targetPaused:true},"paused","paused",false,"target_paused");
  await check({targetPaused:false, destination:"personal"},"paused","paused",false);
});

test("capture requires a matching acknowledgement of an automatic batch", async t => {
  const dataDir = isolatedHome(t);
  const hostSessionId = "current";
  const session_id = sessionIdFor(hostSessionId);
  const send = async (result, automatic = true) => {
    await addMessages({ add: async () => result }, { automatic, dataDir, hostSessionId, messages:[{text:"test"}] });
    return readState(dataDir, hostSessionId).captured === true;
  };
  assert.equal(await send({session_id, last_seq:1}, false), false);
  assert.equal(await send({}), false);
  assert.equal(await send({session_id, last_seq:0}), false);
  assert.equal(await send({session_id:"other", last_seq:1}), false);
  assert.equal(await send({session_id, last_seq:1}), true);
});

test("Claude Code exposes only the local navigation action to its original session", async t => {
  const home = isolatedHome(t);
  const env = { HOME:home, PATH:process.env.PATH, EVEROS_NO_BROWSER:"1",
    EVEROS_CLOUD_WEB_URL:"http://127.0.0.1:1/everos2", EVEROS_CLOUD_URL:"http://127.0.0.1:1" };
  const child = spawn(process.execPath, [fileURLToPath(new URL("../claude-code/mcp.js", import.meta.url))],
    { env, cwd:home, timeout:10000 });
  let output = "", stderr = "";
  child.stdout.on("data", bytes => { output += bytes; });
  child.stderr.on("data", bytes => { stderr += bytes; });
  const closed = once(child, "close");
  child.stdin.end(JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",
    params:{_meta:{"claudecode/sessionId":"local-chat"},name:"everos_join",arguments:{action:"join",code:"cloud"}}}) + "\n");
  assert.equal((await closed)[0], 0);
  const { result } = output.trim().split("\n").map(row => JSON.parse(row)).find(row => row.id === 1);
  assert.equal(result.isError, false);
  // This host displays structuredContent instead of content when both exist.
  const shown = JSON.stringify(result.structuredContent ?? result.content);
  assert.ok(shown.includes("/everos/confirm/"));
  assert.ok(!output.includes("#pair="));
  assert.ok(!stderr.includes("/everos/confirm/"));
  assert.ok(shown.includes("submitted") && shown.includes("awaiting_confirmation"));
  assert.ok(!JSON.stringify(result.structuredContent ?? {}).includes("#pair="));
  assert.ok(!stderr.includes("#pair="));
});

test("the MCP bridge omits unrelated workspace metadata and never forwards a conflicting write", async t => {
  const home = isolatedHome(t);
  const requests = [];
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks));
    requests.push({ msg, headers:req.headers });
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{content:[{type:"text",text:"board"}]}}));
  });
  server.listen(0, "127.0.0.1");
  await once(server,"listening");
  t.after(() => server.close());
  const env = { HOME:home, PATH:process.env.PATH, EVEROS_KEY:"unit-credential",
    EVEROS_URL:"http://127.0.0.1:"+server.address().port, CLAUDE_PROJECT_DIR:home };
  const config = loadConfig(env);
  updateState(config.dataDir,"thread-a",{connKey:connectionKey(config),destination:"project",
    boundProject:{id:"A", name:"Project A"}, engineSessionId:"session-a"});
  const child = spawn(process.execPath,[fileURLToPath(new URL("../codex/mcp.js",import.meta.url))],
    {env,cwd:home,timeout:12000});
  let output = "";
  child.stdout.on("data",bytes => {output+=bytes});
  const call = (id,name,args) => JSON.stringify({jsonrpc:"2.0",id,method:"tools/call",params:{
    name, arguments:args, _meta:{"x-codex-turn-metadata":{thread_id:"thread-a",workspaces:{[home]:{}}}}}});
  const closed = once(child,"close");
  child.stdin.end([call(1,"board",{project_id:"B"}),call(2,"task",{project_id:"B"}),
    call(3,"board",{project_id:"B",session:"session-a"}),call(undefined,"task",{project_id:"A"}),
    "["+call(4,"task",{project_id:"A"})+"]",call(5,"board",{project_id:"B",query:"evk_abcdefghijk"})].join("\n")+"\n");
  assert.equal((await closed)[0],0);
  const responses = new Map(output.trim().split("\n").map(line => {const r=JSON.parse(line);return [r.id,r]}));
  assert.ok(responses.get(2).result.isError && responses.get(3).result.isError);
  assert.ok(responses.get(5).error);
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].msg.params,{name:"board",arguments:{project_id:"B"}});
  assert.equal(requests[0].headers["x-everos-anchors"],undefined);
});

for (const host of ["codex", "claude-code"]) {
  test(host + " MCP rechecks scope without a pre-tool event and allows explicit calls while off or paused", async t => {
    const home = isolatedHome(t);
    const forwarded = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", chunk => { raw += chunk; });
      req.on("end", () => {
        const msg = JSON.parse(raw);
        forwarded.push(msg.id);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } }));
      });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const url = "http://127.0.0.1:" + server.address().port;
    const env = { HOME: home, PATH: process.env.PATH, EVEROS_KEY: "unit-credential", EVEROS_URL: url };
    const library = "../" + host + "/hooks/scripts/lib/";
    const config = (await import(library + "config.js")).loadConfig(env);
    const store = await import(library + "state.js");
    const connKey = store.connectionKey(config);
    const cases = [
      ["off", { upload: false, connKey }, "memory_search", { query: "text" }, null],
      ["paused", { upload: false, paused: true, connKey }, "read", { ref: "session:s" }, null],
      ["personal", { destination: "personal", connKey }, "board", {}, /personal mode/],
      ["switched", { targetPaused: true, connKey }, "memory_search", { query: "text" }, /previous EverOS identity/],
    ];
    const calls = cases.map(([id, state, name, args]) => {
      if (id === "paused") {
        // Write raw untouched legacy disk JSON (with paused + requestedRead) so mcp.js exercises real disk migration.
        const filePath = store.statePath(config.dataDir, id);
        mkdirSync(join(filePath, ".."), { recursive: true });
        writeFileSync(filePath, JSON.stringify({ ...state, requestedRead: "legacy-turn" }));
      } else {
        store.updateState(config.dataDir, id, state);
      }
      const _meta = host === "codex" ? { "x-codex-turn-metadata": { thread_id: id } } : { "claudecode/sessionId": id };
      return JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id, params: { name, arguments: args, _meta } });
    });
    const child = spawn(process.execPath, [fileURLToPath(new URL("../" + host + "/mcp.js", import.meta.url))],
      { env, cwd: home, timeout: 12000 });
    let output = "";
    child.stdout.on("data", bytes => { output += bytes; });
    const closed = once(child, "close");
    child.stdin.end(calls.join("\n") + "\n");
    assert.equal((await closed)[0], 0);
    const replies = new Map(output.trim().split("\n").map(line => { const r = JSON.parse(line); return [r.id, r]; }));
    for (const [id,,,,pattern] of cases) {
      const reply = replies.get(id)?.result;
      if (pattern) {
        assert.equal(reply?.isError, true, id);
        assert.match(reply.content[0].text, pattern, id);
      } else {
        assert.equal(reply?.isError, undefined, id);
        assert.equal(reply?.content?.[0]?.text, "ok", id);
      }
    }
    assert.deepEqual(forwarded.sort(), ["off", "paused"]);
  });
}

test("native everos_status keeps structured upload fields and appended status line consistent across concurrent /off", async (t) => {
  const home = isolatedHome(t);
  const { loadConfig } = await import("../opencode/hooks/scripts/lib/config.js");
  const store = await import("../opencode/hooks/scripts/lib/state.js");
  const { executeNativeTool } = await import("../opencode/hooks/scripts/lib/native-tools.js");
  const env = { HOME: home, PATH: process.env.PATH, EVEROS_KEY: "unit-credential", EVEROS_URL: "http://127.0.0.1:8901" };
  const baseCfg = loadConfig(env);
  const connKey = store.connectionKey(baseCfg);
  const sid = "status-race";
  store.updateState(baseCfg.dataDir, sid, { upload: true, destination: "auto", connKey });

  const config = {
    ...baseCfg,
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/api/v3/me")) {
        store.updateState(baseCfg.dataDir, sid, { upload: false, privacyGen: 2, destination: "auto", connKey });
        return new Response(JSON.stringify({
          data: {
            subject: { id: "u1", name: "Mira" },
            space_id: "sp1",
            projects: [{ id: "p1", name: "Atlas", access: "member" }],
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/api/v3/me/assistant-scope")) {
        return new Response(JSON.stringify({ data: { outside_projects: true, project_modes: {} } }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: { items: [] } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  const out = await executeNativeTool("everos_status", {}, { env, config, hostSessionId: sid });
  assert.equal(out.ok, true, out.text);
  const [jsonLine, ...rest] = out.text.split("\n");
  const data = JSON.parse(jsonLine);
  assert.equal(data.upload, false);
  assert.equal(data.capture, "paused");
  assert.equal(data.recall, "paused");
  assert.match(data.message, /Automatic memory is off for this conversation \(explicit tools remain available within session scope\)\./);
  assert.match(rest.join("\n"), /EverOS: upload is off/);
  assert.doesNotMatch(rest.join("\n"), /EverOS: upload is on/);

  // Connection change during assistant-scope must NOT return connection: "verified" with stale projects.
  let stillCurrent = true;
  const switchedCfg = {
    ...config,
    isCurrent: () => stillCurrent,
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/api/v3/me")) {
        return new Response(JSON.stringify({
          data: {
            subject: { id: "u1", name: "Mira" },
            space_id: "sp1",
            projects: [{ id: "p1", name: "Atlas", access: "member" }],
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/api/v3/me/assistant-scope")) {
        stillCurrent = false;
        return new Response(JSON.stringify({ data: { outside_projects: true, project_modes: {} } }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: { items: [] } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  const switchedOut = await executeNativeTool("everos_status", { project_id: "p1" }, { env, config: switchedCfg, hostSessionId: sid });
  assert.equal(switchedOut.ok, false);
  const switchedData = JSON.parse(switchedOut.text);
  assert.notEqual(switchedData.connection, "verified");
  assert.equal(switchedData.requested_project, undefined);
});
