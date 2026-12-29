import assert from "node:assert/strict";
import fs from "node:fs";
import { connect } from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hosts, lib } from "../build/plugin-registry.mjs";

async function setup(t, host) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-approval-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const load = (file) => import("../" + host + "/" + lib + file + ".js");
  const { loadConfig } = await load("config");
  const { runWorkspaceTool } = await load("workspace");
  const state = await load("state");
  const env = {
    HOME: dir,
    EVEROS_URL: "http://127.0.0.1:8901",
    EVEROS_KEY: "test-operator",
    EVEROS_NO_BROWSER: "1",
  };
  const config = loadConfig(env);
  const project = { id: "P", name: "EverAlgo", access: "admin" };
  const me = { subject: { id: "alex" }, projects: [project] };
  const source = {
    id: "c",
    source: "github",
    name: "Handbook",
    project_id: "P",
    mode: "auto",
    every_minutes: 0,
    config: { repos: ["org/repo"] },
    runs: [],
  };
  const writes = [];
  config.fetchImpl = async (url, init) => {
    const route = new URL(url).pathname.split("/api/v3")[1];
    if (init.method !== "GET") writes.push(route);
    const data =
      route === "/me"
        ? me
        : route === "/projects/P"
          ? { ...project, anchors: [] }
          : route === "/connectors/c"
            ? { ...source, ...JSON.parse(init.body || "{}") }
            : route === "/connectors/c/sync"
              ? { task_id: "task" }
              : {};
    return Response.json({ data });
  };
  const run = async (confirm, ask, options = {}) => {
    const { tool = "everos_connector", args = { project_id: "P", connector_id: "c", action: "sync" } } =
      options;
    const result = await runWorkspaceTool(
      tool,
      { ...args, ...(confirm === undefined ? {} : { confirm }) },
      { config, env, cwd: dir, sessionId: "here", ask },
    );
    return { ok: result.ok, ...JSON.parse(result.text) };
  };
  return { config, source, state, run, writes, me };
}

for (const host of Object.keys(hosts)) {
  test(host + " verifies a live plan choice and reads the target again before writing", async (t) => {
    const { run, source, writes, state, config, me } = await setup(t, host);
    const preview = await run();
    assert.match(preview.confirm, /^[a-f0-9]{24}$/);
    const { confirm } = preview;
    const unexpected = () => assert.fail("no confirmation for invalid plans");
    assert.equal((await run("invalid", unexpected)).ok, false);
    for (const invalid of ["busy", "timed_out", "unanswered", undefined, true, { accepted: true }]) {
      const result = await run(confirm, () => invalid);
      assert.equal(result.status, typeof invalid === "string" ? invalid : "unanswered");
      assert.equal(result.submitted, false);
      assert.equal(result.review_url, undefined);
    }
    const cancelled = await run(confirm, (question) => {
      assert.match(question.question, /EverAlgo/);
      assert.match(question.question, /org\/repo/);
      assert.match(question.question, /alex/);
      assert.doesNotMatch(question.question, /test-operator/);
      return 1;
    });
    assert.equal(cancelled.status, "cancelled");
    assert.equal(
      (
        await run(confirm, () => {
          source.config.repos = ["other/repo"];
          return 0;
        })
      ).ok,
      false,
    );
    source.config.repos = ["org/repo"];
    assert.equal(
      (
        await run(confirm, () => {
          me.subject.id = "other";
          return 0;
        })
      ).ok,
      false,
    );
    me.subject.id = "alex";
    const options = { tool: "everos_project_init", args: { name: "EverAlgo", project_id: "P" } };
    const plan = await run(undefined, unexpected, options);
    assert(plan.confirm, JSON.stringify(plan));
    assert.equal((await run(plan.confirm, () => "cancel", options)).status, "cancelled");
    assert.deepEqual(writes, []);
    const accepted = await run(confirm, () => 0);
    assert.equal(accepted.task_id, "task", JSON.stringify(accepted));
    assert.deepEqual(writes, ["/connectors/c/sync"]);
    const offAllowed = await run(confirm, () => {
      state.updateState(config.dataDir, "here", { upload: false, privacyGen: 2 });
      return 0;
    });
    assert.equal(offAllowed.task_id, "task", JSON.stringify(offAllowed));
    assert.equal(writes.length, 2);
    const stale = await run(confirm, () => {
      state.updateState(config.dataDir, "here", { destination: "personal" });
      return 0;
    });
    assert.equal(stale.ok, false);
    assert.equal(writes.length, 2);
  });
}

test("the Pi extension uses a selection control even when confirm is unavailable", async (t) => {
  const { default: install } = await import("../pi/index.js");
  const box = await setup(t, "pi");
  const before = process.env;
  const send = globalThis.fetch;
  t.after(() => {
    process.env = before;
    globalThis.fetch = send;
  });
  process.env = {
    HOME: box.config.dataDir,
    EVEROS_URL: box.config.url,
    EVEROS_KEY: box.config.key,
    EVEROS_NO_BROWSER: "1",
  };
  globalThis.fetch = box.config.fetchImpl;
  const tools = new Map();
  install({
    on() {},
    registerTool(t) {
      tools.set(t.name, t);
    },
  });
  let choices = 0;
  const ctx = {
    cwd: box.config.dataDir,
    sessionManager: { getSessionId: () => "native" },
    hasUI: true,
    ui: {
      async select(question, options) {
        assert.match(question, /EverAlgo/);
        choices++;
        return options[1];
      },
    },
  };
  const request = { project_id: "P", connector_id: "c", action: "sync" };
  const call = async (args) =>
    JSON.parse(
      (await tools.get("everos_connector").execute("call", args, undefined, undefined, ctx)).content[0].text,
    );
  const preview = await call(request);
  assert.equal((await call({ ...request, confirm: preview.confirm })).status, "cancelled");
  assert.equal(choices, 1);
  assert.deepEqual(box.writes, []);
});

async function openReview(t) {
  const box = await setup(t, "codex");
  const result = await box.run((await box.run()).confirm, () => "browser");
  assert.equal(result.status, "awaiting_confirmation", JSON.stringify(result));
  assert.equal(result.submitted, false);
  assert.deepEqual(box.writes, []);
  const url = new URL(result.review_url);
  assert.equal(url.hostname, "127.0.0.1");
  const challenge = url.hash.split(".")[1];
  url.hash = "";
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.doesNotMatch(await page.text(), /test-operator|Handbook|inline browser-http/);
  const post = (step, body) =>
    fetch(url + "/" + step, {
      method: "POST",
      headers: { origin: url.origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify({ challenge, ...body }),
    });
  const { data } = await (await post("review", {})).json();
  assert.match(data.question, /EverAlgo/);
  assert.doesNotMatch(JSON.stringify(data), /test-operator/);
  assert.equal((await post("confirm", { accept: true, project_id: "other" })).status, 403);
  assert.deepEqual(box.writes, []);
  return { ...box, post };
}

for (const action of ["accept", "cancel", "change"])
  test("private browser review is single use: " + action, async (t) => {
    const { post, source, writes } = await openReview(t);
    if (action === "change") source.config.repos = ["other/repo"];
    const res = await post("confirm", { accept: action !== "cancel" });
    const { data } = await res.json();
    assert.equal(
      data.status,
      action === "cancel" ? "cancelled" : action === "change" ? "unverified" : "applied",
    );
    assert.equal(
      await post("confirm", { accept: true }).then(
        (r) => r.ok,
        () => false,
      ),
      false,
    );
    assert.deepEqual(writes, action === "accept" ? ["/connectors/c/sync"] : []);
  });

for (const accept of [true, false])
  test("Codex fallback requires a fresh local browser choice: " + accept, async () => {
    const { reviewProjectChoice } = await import("../codex/hooks/scripts/lib/workspace-review.js");
    const controller = new AbortController();
    const prompt = { question: "Review only the test folder?", label: "Review", choices: ["Yes", "No"] };
    let opened;
    const page = new Promise(resolve => { opened = resolve; });
    const answer = reviewProjectChoice(prompt, controller.signal, ({reviewUrl}) => {
      opened(new URL(reviewUrl));
      return true;
    });
    let idle, timer;
    try {
      const url = await Promise.race([page, answer]);
      assert.ok(url instanceof URL, "the local review did not open");
      const challenge = url.hash.split(".")[1];
      assert.equal(url.hostname, "127.0.0.1");
      url.hash = "";
      const post = (step, body) => fetch(url + "/" + step, {
        method: "POST",
        headers: { origin: url.origin, "sec-fetch-site": "same-origin", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal((await post("confirm", { challenge: "wrong", accept: true })).status, 403);
      assert.deepEqual((await (await post("review", { challenge })).json()).data, prompt);
      assert.equal((await post("confirm", { challenge, accept, numbers: [1] })).status, 403);
      // Chrome can leave a second connection open without sending a request.
      idle = connect(Number(url.port), url.hostname);
      await once(idle, "connect");
      const { data } = await (await post("confirm", { challenge, accept })).json();
      assert.equal(data.status, accept ? "applied" : "cancelled");
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve("blocked"), 1500); });
      assert.equal(await Promise.race([answer, timeout]), accept ? 0 : 1);
    } finally {
      clearTimeout(timer);
      idle?.destroy();
      controller.abort();
    }
  });
