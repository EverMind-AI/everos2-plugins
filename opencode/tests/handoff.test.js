import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { KEY, startFakeEngine } from "../../codex/tests/helpers/fake-engine.js";

async function fixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-handoff-")));
  const engine = await startFakeEngine({pendingHandoffs:["T1","T2"], transport: "fetch", anchors: { ["path=" + directory]: "P" } });
  const saved = { ...process.env };
  const ids = ["T1"], item = {};
  const http = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let body = "";
    for await (const b of req) body += b;
    const reply = url.pathname.endsWith("/navigation")
      ? Response.json({ data: { sections: [], text: "", handoffs: ids.map(task_id => ({
        ...item, task_id, task_title: "NEVER COPY", summary: "UNTRUSTED", is_new: true,
      })) } })
      : await engine.fetchImpl(url, { headers: req.headers, method: req.method, body });
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(await reply.text());
  });
  await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => http.close(resolve));
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await engine.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  for (const k of Object.keys(process.env)) if (k.startsWith("EVEROS_")) delete process.env[k];
  Object.assign(process.env, { HOME: directory, EVEROS_URL: "http://127.0.0.1:" + http.address().port, EVEROS_KEY: KEY });
  const { EverosPlugin } = await import("../index.js");
  const source = { id: "ses_source", directory, projectID: "repo", workspaceID: "ws" };
  const dest = { ...source, id: "ses_dest" };
  const calls = [], toasts = [];
  const api = {
    lifecycle: { signal: new AbortController().signal },
    route: {
      current: { name: "session", params: { sessionID: source.id } },
      navigate(name, params) { calls.push(["route", name, params]); this.current = { name, params }; },
    },
    state: { path: { directory }, session: { get: id => id === source.id ? source : dest } },
    keymap: { registerLayer(layer) { api.command = layer.commands[0]; } },
    event: { on(name, fn) { api[name] = fn; } },
    ui: {
      toast: x => toasts.push(x), DialogSelect: x => x,
      dialog: { replace(render, close) { api.dialog = render(); api.close = close; }, clear() { api.close?.(); } },
    },
    client: { session: {
      create: async args => { calls.push(["create", args]); return { data: dest }; },
      promptAsync: async args => { calls.push(["prompt", args]); return { response: { ok: true } }; },
    } },
  };
  const server = await EverosPlugin({ directory, client: {
    session: { get: async ({path}) => ({ data: path.id === dest.id ? dest : source }) },
    tui: { showToast: async ({ body }) => { toasts.push(body); await api["tui.toast.show"]?.({ properties: body }); } },
  } });
  const input = { sessionID: source.id };
  const notice = async () => server["experimental.chat.system.transform"](input, { system: [] });
  const chat = (text, extra = {}) => server["chat.message"](input, { parts: [{ type: "text", text, ...extra }] });
  return { api, source, dest, ids, item, server, calls, toasts, chat, notice, engine, async install() {
    const { default: plugin } = await import("../tui.js");
    await plugin.tui(api);
  } };
}

test("OpenCode stops explicit new-chat requests before the source model and offers a manual fallback", async t => {
  const f = await fixture(t);
  await f.notice();
  for (const text of ["你好", "接手", "就在这里接手", "介绍新对话接手的用法"]) await f.chat(text);
  await f.chat("新对话接手", { synthetic: true });
  assert.equal(f.toasts.length, 0);
  for (const text of ["新会话接手", "新对话接受", "新对话接手"]) {
    await assert.rejects(f.chat(text), /\/new.*task:T1/s);
  }
  assert.deepEqual(f.calls, []);
  assert.doesNotMatch(JSON.stringify(f.toasts), /NEVER COPY|UNTRUSTED/);
});

test("OpenCode confirms in the matching TUI and submits only after navigating to a fresh root session", async t => {
  const f = await fixture(t);
  await f.install();
  await f.notice();
  await assert.rejects(f.chat("新对话接手"), /task:T1/);
  assert.deepEqual(f.calls, []);
  await f.api.dialog.onSelect(f.api.dialog.options[0]);
  assert.deepEqual(f.calls.map(c => c[0]), ["create", "route", "prompt"]);
  assert.equal(f.calls[0][1].parentID, undefined);
  assert.equal(f.calls[0][1].workspaceID, "ws");
  assert.equal(f.calls[0][1].directory, f.source.directory);
  assert.equal(f.calls[1][2].sessionID, f.dest.id);
  const prompt = f.calls[2][1];
  assert.equal(prompt.sessionID, f.dest.id);
  assert.equal(prompt.parts.length, 1);
  assert.match(prompt.parts[0].text, /P.*task:T1/s);
  assert.doesNotMatch(JSON.stringify(prompt), /NEVER COPY|UNTRUSTED|ses_source/);
  assert.ok(!f.engine.requests.some(r => r.path === "/mcp" && r.body.params?.name === "task"));
});

test("OpenCode only offers a choice for ambiguous requests and respects closing the chooser", async t => {
  const f = await fixture(t);
  f.ids.push("T2");
  await f.install();
  await f.notice();
  await assert.rejects(f.chat("新会话接手"), /选择/);
  assert.deepEqual(f.api.dialog.options.map(o => o.value), ["T1", "T2"]);
  f.api.close();
  await f.api.dialog.onSelect(f.api.dialog.options[1]);
  assert.deepEqual(f.calls, []);
  assert.equal(f.api.command.slashName, "everos-handoff-new");
  await f.api.command.run();
  await f.api.dialog.onSelect(f.api.dialog.options[1]);
  assert.match(f.calls.at(-1)[1].parts[0].text, /task:T2/);
});

for (const failure of ["workspace", "parent", "navigation", "reassigned", "profile", "unavailable", "delivery"]) {
  test("OpenCode handles " + failure + " without a source claim or automatic retry", async t => {
    const f = await fixture(t);
    await f.install();
    await f.notice();
    await f.api.command.run();
    if (failure === "workspace") f.dest.workspaceID = "other";
    if (failure === "parent") f.dest.parentID = f.source.id;
    if (failure === "navigation") f.api.route.navigate = () => {};
    if (failure === "unavailable") delete f.api.client.session.create;
    if (failure === "profile") process.env.EVEROS_KEY = "evk_other_user";
    if (failure === "delivery") f.api.client.session.promptAsync = async args => {
      f.calls.push(["attempt", args]);
      return { error: "timeout" };
    };
    if (failure === "reassigned") {
      const navigate = f.api.route.navigate.bind(f.api.route);
      f.api.route.navigate = (...args) => { navigate(...args); f.ids.length = 0; };
    }
    await f.api.dialog.onSelect(f.api.dialog.options[0]);
    assert.equal(f.calls.filter(c => c[0] === "prompt").length, 0);
    assert.equal(f.calls.filter(c => c[0] === "attempt").length, failure === "delivery" ? 1 : 0);
    if (["profile", "unavailable"].includes(failure)) assert.deepEqual(f.calls, []);
    if (["navigation", "unavailable", "delivery"].includes(failure)) assert.match(f.toasts.at(-1).message, /task:T1/);
  });
}

test("OpenCode rechecks the destination recipient, status and holder before a claim", async t => {
  const f = await fixture(t);
  await f.notice();
  await f.install();
  await f.api.command.run();
  await f.api.dialog.onSelect(f.api.dialog.options[0]);
  const first = f.calls.at(-1)[1].parts;
  const input = { sessionID: f.dest.id };
  await f.server["chat.message"](input, { parts: first });
  await f.server["experimental.chat.system.transform"](input, { system: [] });
  const { engineSessionIdFor } = await import("../hooks/scripts/lib/state.js");
  const { loadConfig } = await import("../hooks/scripts/lib/config.js");
  const session = engineSessionIdFor(loadConfig().dataDir, f.dest.id);
  const check = (extra = {}) => f.server["tool.execute.before"]({ ...input, tool: "everos_task" },
    { args: { project_id: "P", id: "T1", session, action: "update", status: "in_progress", ...extra } });
  await check();
  for (const args of [{ id: "T2" }, { session: f.source.id }, { force: true }]) await assert.rejects(check(args));
  for (const [k, v] of Object.entries({ holder: "busy", status: "done", assignee_subject_id: "other" })) {
    f.item[k] = v;
    await assert.rejects(check(), /交接/);
    delete f.item[k];
  }
});
