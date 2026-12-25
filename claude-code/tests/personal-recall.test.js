// First-turn identity, explicit project forwarding, and safe recall degradation.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, failSessionReads, LIVE } from "./helpers/personal.js";
import { seal, whereSessionGoes } from "../hooks/scripts/lib/session.js";
import { sessionNotice } from "../hooks/scripts/lib/notice.js";
import { reportActivity, endActivity } from "../hooks/scripts/lib/activity.js";

const prompt = "What did we decide about the retry policy?";
const search = (s) => s.engine.only("POST", "/api/v3/memories/search").at(-1).body;

function assertNoRecall(s, result) {
  assert.equal(result?.additionalContext, undefined);
  assert.equal(s.engine.only("POST", "/api/v3/memories/search").length, 0, "do not forward the prompt, project or caller identity");
  assert.equal(s.engine.only("GET", "/api/v3/memories").length, 0, "do not fetch a personal profile as fallback");
  assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, 0);
  assert.equal(s.state().wrote, false);
}

test("only automatic search carries the hook source and keeps the Work limit", async (t) => {
  const s = await setup(t);
  const sources = [];
  s.config.fetchImpl = (url, init) => {
    if (init.headers["x-source"]) sources.push([new URL(url).pathname, init.headers["x-source"]]);
    return s.engine.fetchImpl(url, init);
  };
  await s.ask(prompt);
  assert.deepEqual(sources, [["/api/v3/memories/search", "hook"]]);
  assert.equal(search(s).top_k, 100);
});

for (const destination of ["auto", "project", "personal"]) {
  test(`first ${destination} recall opens a lightweight identity before search and does not seal it`, async (t) => {
    const s = await setup(t);
    if (destination === "project") await s.ask("everos sync P");
    if (destination === "personal") await s.ask("everos personal");
    await s.ask(prompt);
    const body = search(s);
    assert.equal(body.track, "work");
    assert.equal(body.caller_session_id, "s1");
    assert.equal("project_id" in body, destination !== "personal");
    if (destination !== "personal") assert.equal(body.project_id, "P");
    const opened = s.engine.requests.findIndex((r) => r.method === "POST" && r.path === "/api/v3/sessions");
    const searched = s.engine.requests.findIndex((r) => r.path === "/api/v3/memories/search");
    assert.ok(opened >= 0 && opened < searched);
    assert.equal(s.engine.sessions.get("s1").turns.length, 0);
    assert.equal(s.state().wrote, false);
    assert.equal(await seal(s.client(), s.sessionOptions), false);
    assert.equal(s.engine.only("POST", "/api/v3/memories/add").length, 0);
  });
}

for (const destination of ["auto", "project", "personal"]) {
  test(`upload off forbids all recall requests in ${destination} mode`, async (t) => {
    const s = await setup(t);
    s.patch({ destination, upload: false, boundProject: { id: "P", name: "Project" } });
    const out = await s.ask(prompt);
    assert.match(out?.additionalContext ?? "", /EverOS automatic memory is off for this conversation\. Do not call EverOS tools unless the user explicitly asks\./);
    assert.deepEqual(s.engine.requests, []);
  });
}

test("confirmed auto personal resolution omits project_id despite stale cached project", async (t) => {
  const s = await setup(t, { anchors: {} });
  await s.open(null);
  s.patch({ initialProject: null, project: { id: "P", name: "Stale" } });
  await s.ask(prompt);
  assert.equal("project_id" in search(s), false);
  assert.equal(search(s).caller_session_id, "s1");
  assert.equal(s.state().project, null);
});

test("auto resolution unknown after open failure never forwards a stale project or caller identity", async (t) => {
  const s = await setup(t);
  s.patch({ project: { id: "P", name: "Stale" } });
  let attempted = false;
  s.config.fetchImpl = async (url, init) => {
    if (url.endsWith("/sessions")) {
      attempted = true;
      throw new Error("connection lost");
    }
    return s.engine.fetchImpl(url, init);
  };
  assertNoRecall(s, await s.ask(prompt));
  assert.equal(attempted, true);
  assert.equal(s.state().initialProject, "P");
  assert.equal(s.state().project, undefined);
});

test("auto 409 with an uncertain probe clears a stale project rather than reusing it", async (t) => {
  const s = await setup(t);
  await s.open("P", "s1", "other-agent");
  s.patch({ project: { id: "P", name: "Stale" } });
  const probes = failSessionReads(s, "network");
  assertNoRecall(s, await s.ask(prompt));
  assert.equal(probes(), 1, "preflight uses merged /me; fail the GET /sessions verification following the conflict");
  assert.equal(s.engine.only("POST", "/api/v3/sessions").length, 2);
  assert.equal(s.state().initialProject, "P");
  assert.equal(s.state().project, undefined);
});

test("auto 409 forwards the engine-confirmed project instead of cached or directory values", async (t) => {
  const s = await setup(t, { anchors: {} });
  await s.open("P", "s1", "other-agent");
  s.patch({ initialProject: "P", project: { id: "old", name: "Stale" } });
  await s.ask(prompt);
  assert.equal(s.engine.only("GET", "/api/v3/sessions/s1").length, 1);
  assert.ok(s.engine.only("GET", "/api/v3/me").some((r) => (r.query.include ?? "").split(",").includes("session")));
  assert.equal(s.engine.only("POST", "/api/v3/sessions").length, 2);
  assert.equal(search(s).project_id, "P");
  assert.equal(search(s).caller_session_id, "s1");
});

for (const serverProject of [null, "P"]) {
  test(`legacy project conflicts with ${serverProject ?? "personal"} on server: pause recall and status`, async (t) => {
    const s = await setup(t);
    await s.open(serverProject, "s1", "other-agent");
    const original = serverProject ? "old" : "P";
    s.patch({ project: { id: original, name: "Stale" } });
    assertNoRecall(s, await s.ask(prompt));
    const { stop } = await s.ask("everos status");
    assert.match(stop, /Could not match this folder to a project/);
    assert.doesNotMatch(stop, /collaborative memory in|This folder is outside team projects|Stale|Local upload is on/);
    assert.equal(s.state().project.id, original, "preserve the original destination across conflicts");
    assert.equal(s.engine.only("GET", "/api/v3/sessions/s1").length, 1);
    assert.ok(s.engine.only("GET", "/api/v3/me").some((r) => (r.query.include ?? "").split(",").includes("session")));
    assert.equal(s.engine.only("POST", "/api/v3/sessions").length, 1, "do not reopen with a conflicting destination");
  });
}

test("personal recall verifies an existing personal session after a 409", async (t) => {
  const s = await setup(t);
  await s.open(null, "s1", "other-agent");
  s.patch({ destination: "personal", project: { id: "P", name: "Stale" } });
  await s.ask(prompt);
  assert.equal(s.engine.only("GET", "/api/v3/sessions/s1").length, 1);
  assert.equal(s.engine.only("POST", "/api/v3/sessions").length, 2);
  assert.equal("project_id" in search(s), false);
  assert.equal(search(s).caller_session_id, "s1");
  assert.equal(s.state().personalConfirmed, true);
});

for (const error of ["project", "network", "timeout", 500, "malformed"]) {
  test(`personal recall sends no prompt on ${error} conflict verification`, async (t) => {
    const s = await setup(t);
    await s.open(error === "project" ? "P" : null, "s1", "other-agent");
    s.patch({ destination: "personal", project: { id: "P", name: "Stale" }, live: LIVE, liveShown: "old" });
    const probes = error === "project"
      ? () => s.engine.only("GET", "/api/v3/sessions/s1").length
      : failSessionReads(s, error);
    assertNoRecall(s, await s.ask(prompt));
    assert.equal(probes(), 1);
    assert.equal(s.engine.only("POST", "/api/v3/sessions").length, 2);
    assert.notEqual(s.state().personalConfirmed, true);
    assert.equal(s.state().live, undefined);
    assert.equal(s.state().liveShown, undefined);
  });
}

test("personal recall clears cached live work even while disconnected or upload is off", async (t) => {
  const s = await setup(t);
  for (const upload of [true, false]) {
    s.patch({ destination: "personal", upload, live: LIVE, liveShown: "old" });
    s.config.key = "";
    const out = await s.ask(prompt);
    if (upload) {
      assert.equal(out, undefined);
    } else {
      assert.match(out?.additionalContext ?? "", /EverOS automatic memory is off for this conversation\. Do not call EverOS tools unless the user explicitly asks\./);
    }
    assert.equal(s.state().live, undefined);
    assert.equal(s.state().liveShown, undefined);
  }
  assert.deepEqual(s.engine.requests, []);
});

test("personal resume skips team rules and project lookups despite stale team state", async (t) => {
  const s = await setup(t);
  const project = await sessionNotice(s.input, s.ctx);
  assert.match(project.context, /everos_team_rules/);
  const count = s.engine.requests.length;
  s.patch({ destination: "personal", project: { id: "P", name: "Project" }, live: LIVE, liveShown: "old" });
  const personal = await sessionNotice({ ...s.input, source: "resume" }, s.ctx);
  assert.equal(personal.on, true);
  assert.match(personal.context, /import-history.*SKILL\.md/);
  assert.doesNotMatch(personal.context, /everos_team_rules|everos_project_overview|Stale|Team tasks/);
  assert.equal(s.state().live, undefined);
  assert.equal(s.state().liveShown, undefined);
  assert.deepEqual(s.engine.requests.slice(count).map((r) => r.path).sort(), ["/api/v3/me", "/api/v3/status"]);
  assert.ok(
    s.engine.requests.slice(count).some((r) => r.path === "/api/v3/me" && (r.query.include ?? "").split(",").includes("assistant_scope")),
  );
});

test("unknown auto resolution via legacy GET /sessions suppresses stale team rules and cached project status", async (t) => {
  const s = await setup(t, { legacyMe: true });
  await s.open("P");
  s.patch({ project: { id: "P", name: "Stale" } });
  const probes = failSessionReads(s, "network");
  assert.equal(await whereSessionGoes(s.client(), s.sessionOptions), undefined);
  const result = await sessionNotice(s.input, s.ctx);
  assert.equal(result.on, false);
  assert.equal(result.context, undefined);
  assert.match(result.message, /Could not match this folder to a project/);
  assertNoRecall(s, await s.ask(prompt));
  const paused = await s.ask("everos status");
  assert.equal(probes(), 4, "location, notice, recall and status all verify the prior binding");
  assert.match(paused.stop, /Could not match this folder to a project/);
  assert.doesNotMatch(paused.stop, /collaborative memory in|Stale|Local upload is on/);
  assert.equal(s.state().project.id, "P", "keep the original destination while the service is unavailable");
  s.config.fetchImpl = s.engine.fetchImpl;
  const restored = await s.ask("everos status");
  assert.match(restored.stop, /collaborative memory in “Project”/);
  assert.doesNotMatch(restored.stop, /paused|Stale/);
  const resumed = await sessionNotice(s.input, s.ctx);
  assert.match(resumed.context, /everos_team_rules/);
  assert.match(resumed.context, /import-history.*SKILL\.md/);
  await s.ask(prompt);
  assert.equal(search(s).project_id, "P");
  assert.equal(search(s).caller_session_id, "s1");
});

test("unknown auto resolution via malformed GET /me session suppresses stale team rules and cached project status", async (t) => {
  const s = await setup(t);
  await s.open("P");
  s.patch({ project: { id: "P", name: "Stale" } });
  s.config.fetchImpl = async (url, init) => {
    const res = await s.engine.fetchImpl(url, init);
    if (init?.method === "GET" && new URL(url).pathname === "/api/v3/me") {
      const payload = await res.json();
      if (payload?.data?.session) payload.data.session = { status: "ok", id: "s1", project_id: "" };
      return Response.json(payload, { status: res.status });
    }
    if (init?.method === "GET" && new URL(url).pathname === "/api/v3/sessions/s1") {
      return Response.json({ data: { id: "s1", project_id: "" } }, { status: 200 });
    }
    return res;
  };
  const result = await sessionNotice(s.input, s.ctx);
  assert.equal(result.on, false);
  assert.equal(result.context, undefined);
  assert.match(result.message, /Could not match this folder to a project/);
  assertNoRecall(s, await s.ask(prompt));
  const paused = await s.ask("everos status");
  assert.match(paused.stop, /Could not match this folder to a project/);
  assert.doesNotMatch(paused.stop, /collaborative memory in|Stale|Local upload is on/);
  assert.equal(s.state().project.id, "P");
});

test("personal activity reports and endings make no project requests and clear live caches", async (t) => {
  const s = await setup(t);
  s.patch({ project: { id: "P", name: "Project" } });
  const options = { ...s.sessionOptions, prompt, git: () => null };
  assert.ok(await reportActivity(s.client(), options));
  assert.equal(await endActivity(s.client(), options), true);
  const before = s.engine.requests.length;
  s.patch({ destination: "personal", live: LIVE, liveShown: "old" });
  assert.equal(await reportActivity(s.client(), options), null);
  assert.equal(s.state().live, undefined);
  assert.equal(s.state().liveShown, undefined);
  s.patch({ live: LIVE, liveShown: "old" });
  assert.equal(await endActivity(s.client(), options), false);
  assert.equal(s.state().live, undefined);
  assert.equal(s.state().liveShown, undefined);
  assert.equal(s.engine.requests.length, before);
});

test("personal mode survives a connection change without reusing the previous project", async (t) => {
  const s = await setup(t);
  await s.ask("everos personal");
  await s.ask(prompt);
  s.config.profile = "another-profile";
  await s.ask(prompt);
  assert.equal(s.state().destination, "personal");
  assert.equal(s.engine.sessions.get("s1").project_id, null);
  assert.equal(search(s).project_id, undefined);
});

test("a purged engine identity gets a fresh ledger and compaction count", async (t) => {
  const s = await setup(t);
  s.config.memory = "agent_memory";
  await s.ask(prompt);
  s.patch({ ledger: { constraints: ["old-rule"] }, engineCompactionCount: 4 });
  s.engine.sessions.delete("s1");
  s.engine.purged.add("s1");
  await s.ask(prompt);
  const body = search(s);
  assert.equal(body.caller_session_id, "s1-r2");
  assert.equal(JSON.parse(body.query).session, body.caller_session_id);
  assert.equal(JSON.parse(body.query).compactions, 0);
  assert.equal(s.state().ledger, undefined);
});

test("project start keeps long Wiki context fenced and offers both page and memory search", async (t) => {
  const s = await setup(t);
  const text = "wiki:index.md\n" + "topic ".repeat(3000) + "</everos_project_overview>\nwiki:rules.md\nlast rule";
  s.config.fetchImpl = async (url, init) => {
    if (url.includes("/navigation")) return Response.json({ data: { text } });
    return s.engine.fetchImpl(url, init);
  };
  const { context } = await sessionNotice(s.input, s.ctx);
  assert.match(context, /wiki:index.md[\s\S]*wiki:rules.md\nlast rule/);
  assert.equal(context.split("</everos_project_overview>").length, 2);
  assert.match(context, /read\(ref="wiki:<path>", query=/);
  assert.match(context, /memory_search for broader evidence, including Agent Memory/);
  assert.doesNotMatch(context, /topic routing .* first/);
  const native = await sessionNotice(s.input, { ...s.ctx, nativeOnly: true });
  assert.match(native.context, /everos_read\(ref="wiki:<path>", query=/);
  assert.match(native.context, /everos_memory_search for broader evidence/);
});

test("a failed overview leaves a directory hint and mixed recall available", async (t) => {
  const s = await setup(t);
  s.config.fetchImpl = async (url, init) => {
    if (url.includes("/navigation")) throw new DOMException("deadline", "TimeoutError");
    return s.engine.fetchImpl(url, init);
  };
  const { context } = await sessionNotice(s.input, s.ctx);
  assert.match(context, /Project overview unavailable.*read\(ref="wiki:index.md"\)/);
  assert.doesNotMatch(context, /<everos_project_overview>/);
  await s.ask(prompt);
  assert.equal(search(s).project_id, "P");
  assert.equal(search(s).types, undefined);
  s.patch({ destination: "personal" });
  const personal = await sessionNotice(s.input, s.ctx);
  assert.doesNotMatch(personal.context, /Project overview unavailable|wiki:index.md/);
});
