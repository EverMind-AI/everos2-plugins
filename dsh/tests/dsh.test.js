import { confirmReview } from "../../tests/confirm-review.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as dshPlugin from "../index.js";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";

function makeInviteCode(url) {
  const raw = JSON.stringify({ u: url, s: "0123456789abcdef0123456789abcdef" });
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes = Buffer.from(raw, "utf8");
  let bits = 0, val = 0, out = "";
  for (const b of bytes) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(val >> bits) & 31];
    }
  }
  if (bits > 0) out += alphabet[(val << (5 - bits)) & 31];
  return `evr-inv-${out}`;
}

test("DSH native Cordis plugin against strict fake engine: join -> pre-step -> session/event -> guard -> flush", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-dsh-"));
  const engine = await startFakeEngine({
    anchors: { [`path=${home}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    searchFn: () => ({
      items: [{
        id: "m1",
        scope: { kind: "project", id: "proj-1" },
        type: "message",
        version: 1,
        content: "DSH uses Cordis pre-step waterfall",
        source: { subject: "bob", session: "x", project: "proj-1", at: "2026-11-17T09:00:00Z" },
        why: { route: "bm25", rank: 1 },
      }],
      meta: { truncated: null, degraded: [] },
    }),
  });
  const prevHome = process.env.HOME;
  const prevUrl = process.env.EVEROS_URL;
  const prevKey = process.env.EVEROS_KEY;
  process.env.HOME = home;
  delete process.env.EVEROS_URL;
  delete process.env.EVEROS_KEY;
  try {
    const events = new Map();
    const tools = new Map();
    const ctx = {
      on: (ev, fn) => events.set(ev, fn),
      tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); } },
    };
    dshPlugin.apply(ctx);
    const agent = { sessionId: "dsh-1", cwd: home };
    const session = { id: "dsh-1", meta: { cwd: home } };

    const joinTool = tools.get("everos_join");
    const joinVal = await joinTool.execute({ code: makeInviteCode(engine.url) }, { agent });
    assert.equal(joinVal.ok, true);
    const blocks = joinTool.output.render({}, joinVal);
    assert.doesNotMatch(blocks[0].text, new RegExp(KEY));
    await confirmReview(blocks[0].text);

    events.get("agent/created")({ agent });
    const stepDecision = await events.get("agent/pre-step")(
      { agent },
      async () => ({
        kind: "enter",
        messages: [
          { role: "system", content: "SYSTEM_RULES" },
          { role: "user", content: [{ type: "text", text: "How does DSH hook into turns?" }] },
        ],
      }),
    );
    assert.equal(stepDecision.kind, "enter");
    assert.equal(stepDecision.messages[0].content, "SYSTEM_RULES", "non-user messages must not be mutated");
    assert.ok(stepDecision.messages[1].content.some((b) => b.text.includes("Cordis pre-step")));

    // Real DSH SessionEvent carries payload in `event.data` and timestamp in `event.time`;
    // synthetic `<system-reminder>` user messages must be skipped and `<everos_context>` stripped cleanly.
    events.get("session/event")(session, {
      type: "user/message",
      seq: 1,
      time: Date.now(),
      data: {
        id: "u1",
        source: "human",
        content: "<everos_context>\nEverOS: upload is on\n<everos_memory>injected</everos_memory>\n</everos_context>\n\nHow does DSH hook into turns?",
      },
    });
    events.get("session/event")(session, {
      type: "user/message",
      seq: 2,
      time: Date.now() + 1,
      data: {
        id: "u-sys",
        source: "injected",
        content: "<system-reminder>DSH internal context</system-reminder>",
      },
    });
    events.get("session/event")(session, {
      type: "assistant/message",
      seq: 3,
      time: Date.now() + 2,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "a1",
          content: [
            { type: "text", text: "Through Cordis events." },
            { type: "tool-call", id: "tc1", name: "read", arguments: { file: "index.js" } },
          ],
        },
      },
    });
    events.get("session/event")(session, { type: "turn/end", seq: 4, time: Date.now() + 3, data: { turn: 1 } });
    // session/flush is a checkpoint: awaits pending turn/end write WITHOUT prematurely sealing
    await events.get("session/flush")(session);
    const addsAfterFlush = engine.only("POST", "/api/v3/memories/add");
    assert.equal(addsAfterFlush.length, 1, "session/flush must await turn write without sealing");
    const turnBody = addsAfterFlush[0].body;
    assert.equal(turnBody.messages.length, 2, "synthetic DSH system-reminder must be skipped");
    assert.equal(turnBody.messages[0].content, "How does DSH hook into turns?");
    assert.deepEqual(turnBody.messages[1].tool_calls, [
      { id: "tc1", type: "function", function: { name: "read", arguments: "{\"file\":\"index.js\"}" } },
    ]);

    // everos_project_context calls real MCP `navigation`
    const navVal = await tools.get("everos_project_context").execute({}, { agent });
    assert.equal(navVal.ok, true);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "navigation");

    // /everos:sync after drained turn must still see sessionHistory
    const syncDecision = await events.get("agent/pre-step")(
      { agent },
      async () => ({ kind: "enter", messages: [{ role: "user", content: "/everos:sync" }] }),
    );
    assert.match(syncDecision.messages[0].content, /synced 2 of 2 local messages/i);

    await events.get("agent/pre-step")(
      { agent, messages: [{ role: "user", content: "/everos:off" }] },
      async () => ({ kind: "enter", messages: [{ role: "user", content: "/everos:off" }] }),
    );
    const reqsBeforeOffStep = engine.requests.length;
    const offStep = await events.get("agent/pre-step")(
      { agent },
      async () => ({ kind: "enter", messages: [{ role: "user", content: "off turn question" }] }),
    );
    assert.equal(engine.requests.length, reqsBeforeOffStep, "off session must not run automatic recall");
    assert.match(JSON.stringify(offStep.messages), /EverOS automatic memory is off for this conversation\. Do not call EverOS tools unless the user explicitly asks\./);
    const preExec = await events.get("tools/pre-execute")(
      { name: "mcp_everos_memory_search", args: { query: "x" }, agent },
      async () => ({ kind: "allow" }),
    );
    assert.equal(preExec.kind, "allow", "upload off must not block explicit MCP tool calls");
    const personalAgent = { sessionId: "dsh-personal-1", cwd: home };
    await events.get("agent/pre-step")(
      { agent: personalAgent },
      async () => ({ kind: "enter", messages: [{ role: "user", content: "/everos:personal" }] }),
    );
    const personalDenied = await events.get("tools/pre-execute")(
      { name: "mcp_everos_board", args: {}, agent: personalAgent },
      async () => ({ kind: "allow" }),
    );
    assert.equal(personalDenied.kind, "deny", "personal mode must still deny team tools");

    // Re-enable upload and verify agent/disposed triggers seal
    await events.get("agent/pre-step")(
      { agent, messages: [{ role: "user", content: "/everos:on" }] },
      async () => ({ kind: "enter", messages: [{ role: "user", content: "/everos:on" }] }),
    );
    events.get("agent/disposed")({ agent });
    await new Promise((r) => setTimeout(r, 100));
    const allAdds = engine.only("POST", "/api/v3/memories/add");
    assert.equal(allAdds[allAdds.length - 1].body.end_of_session, true, "agent/disposed must seal the session");
  } finally {
    process.env.HOME = prevHome;
    if (prevUrl !== undefined) process.env.EVEROS_URL = prevUrl;
    if (prevKey !== undefined) process.env.EVEROS_KEY = prevKey;
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("DSH AgentMemory mode: plugin.json, XML render, before, ledger dedupe, session/compacted reset, fail-closed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-dsh-am-"));
  const cfgDir = path.join(home, ".config/everos2");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "plugin.json"), JSON.stringify({ memory: "agent_memory", lang: "en" }));

  const amItems = [
    { id: "n-dsh", type: "agent_node", version: 1, content: "DSH Cordis\nAdapt AgentMemory", source: { at: "2026-12-11T08:00:00Z" }, why: { route: "task/new", rank: 1 } },
    { id: "s-dsh", type: "state", version: 1, content: "Session events feed AgentMemory", source: { at: "2026-12-11T08:05:00Z" }, why: { route: "state", rank: 2 } },
    { id: "ctx-dsh", type: "constraint_context", version: 1, content: "DSH Rules", why: { route: "context", rank: 1 } },
    { id: "c-dsh", type: "constraint", version: 1, content: "Never seal on session/flush checkpoint", source: { at: "2026-12-11T08:00:00Z" }, why: { route: "constraint", rank: 1 } },
  ];
  const engine = await startFakeEngine({
    anchors: { [`path=${home}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    searchFn: () => ({ items: amItems, meta: { truncated: null, degraded: [] } }),
  });
  const prevHome = process.env.HOME;
  const prevUrl = process.env.EVEROS_URL;
  const prevKey = process.env.EVEROS_KEY;
  process.env.HOME = home;
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  try {
    const events = new Map();
    const tools = new Map();
    const ctx = {
      on: (ev, fn) => events.set(ev, fn),
      tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); } },
    };
    dshPlugin.apply(ctx);
    const agent = { sessionId: "dsh-am", cwd: home };
    const session = { id: "dsh-am", meta: { cwd: home } };

    events.get("agent/created")({ agent });
    const d1 = await events.get("agent/pre-step")(
      { agent },
      async () => ({ kind: "enter", messages: [{ role: "user", content: "What should session/flush do?" }] }),
    );
    assert.match(d1.messages[0].content, /<constraints context="DSH Rules">/);
    assert.match(d1.messages[0].content, /Never seal on session\/flush checkpoint/);
    const s1 = engine.only("POST", "/api/v3/memories/search").at(-1).body;
    assert.equal(s1.top_k, 100);
    assert.equal(JSON.parse(s1.query).host, "dsh");

    events.get("session/event")(session, { type: "user/message", seq: 1, time: Date.now(), data: { id: "u1", source: "human", content: "What should session/flush do?" } });
    events.get("session/event")(session, { type: "assistant/message", seq: 2, time: Date.now() + 1, data: { message: { id: "a1", content: "Only await pending writes." } } });
    events.get("session/event")(session, { type: "turn/end", seq: 3, time: Date.now() + 2, data: { turn: 1 } });
    await events.get("session/flush")(session);
    assert.equal(engine.only("POST", "/api/v3/sessions").at(-1).body.mode, "work");
    assert.equal(engine.only("POST", "/api/v3/collab/projects/proj-1/activity").length, 0);

    // Turn 2: before populated + ledger deduplicates leaves
    const d2 = await events.get("agent/pre-step")(
      { agent },
      async () => ({ kind: "enter", messages: [{ role: "user", content: "Now wire agent/disposed cleanup" }] }),
    );
    const env2 = JSON.parse(engine.only("POST", "/api/v3/memories/search").at(-1).body.query);
    assert.deepEqual(env2.before, [["user", "What should session/flush do?"], ["agent", "Only await pending writes."]]);
    assert.doesNotMatch(d2.messages[0].content, /Never seal on session\/flush checkpoint/);

    // session/compacted writes compaction boundary & resets ledger
    events.get("session/event")(session, { type: "session/compacted", seq: 4, time: Date.now() + 3, data: { id: "dsh-cmp-1" } });
    await events.get("session/flush")(session);
    const cmpAdd = engine.only("POST", "/api/v3/memories/add").find((r) => r.body.messages?.some((m) => m.role === "compaction"));
    assert.ok(cmpAdd, "expected compaction boundary written on session/compacted");

    // Turn 3 re-delivers after compaction
    const d3 = await events.get("agent/pre-step")(
      { agent },
      async () => ({ kind: "enter", messages: [{ role: "user", content: "Remind me the flush rule" }] }),
    );
    assert.match(d3.messages[0].content, /Never seal on session\/flush checkpoint/);
    assert.equal(JSON.parse(engine.only("POST", "/api/v3/memories/search").at(-1).body.query).compactions, 1);

    // Corrupt state fails closed on tools/pre-execute
    fs.writeFileSync(path.join(home, ".everos2/plugins/dsh/state/dsh-am.json"), "{broken");
    const preExec = await events.get("tools/pre-execute")(
      { name: "everos_memory_search", args: { query: "x" }, agent },
      async () => ({ kind: "allow" }),
    );
    assert.equal(preExec.kind, "deny");
  } finally {
    process.env.HOME = prevHome;
    if (prevUrl !== undefined) process.env.EVEROS_URL = prevUrl;
    else delete process.env.EVEROS_URL;
    if (prevKey !== undefined) process.env.EVEROS_KEY = prevKey;
    else delete process.env.EVEROS_KEY;
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("DSH registers all consolidated native tools and dispatches governance and collab calls", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-dsh-parity-"));
  const engine = await startFakeEngine({
    anchors: { [`path=${home}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  const prevHome = process.env.HOME;
  const prevUrl = process.env.EVEROS_URL;
  const prevKey = process.env.EVEROS_KEY;
  process.env.HOME = home;
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  try {
    const tools = new Map();
    dshPlugin.apply({
      on: () => {},
      tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name); } },
    });
    const expected = [
      "everos_project_init",
      "everos_connector",
      "everos_join",
      "everos_status",
      "everos_recording_settings",
      "everos_session_project",
      "everos_memory_search",
      "everos_memory_audit",
      "everos_memory_correct",
      "everos_memory_purge",
      "everos_memory_rule",
      "everos_read",
      "everos_project_context",
      "everos_board",
      "everos_current",
      "everos_decide",
      "everos_push",
      "everos_wiki_create",
      "everos_task",
      "everos_task_handoff",
      "everos_task_deliver",
    ];
    assert.deepEqual([...tools.keys()].sort(), [...expected].sort());
    const agent = { sessionId: "dsh-parity", cwd: home };
    for (const [toolName, args, expectedMcp] of [
      ["everos_memory_audit", { contains: "token" }, "memory_audit"],
      ["everos_memory_correct", { items: [{ memory_id: "m1", text: "fix" }] }, "memory_correct"],
      ["everos_memory_purge", { targets: [{ kind: "session", session_id: "s1" }], dry_run: true }, "memory_purge"],
      ["everos_memory_rule", { action: "list" }, "memory_rule"],
      ["everos_board", { section: "tasks" }, "board"],
      ["everos_task", { action: "create", title: "Ship DSH parity" }, "task"],
    ]) {
      const res = await tools.get(toolName).execute(args, { agent });
      assert.equal(res.ok, true);
      assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, expectedMcp);
    }
  } finally {
    process.env.HOME = prevHome;
    if (prevUrl !== undefined) process.env.EVEROS_URL = prevUrl;
    else delete process.env.EVEROS_URL;
    if (prevKey !== undefined) process.env.EVEROS_KEY = prevKey;
    else delete process.env.EVEROS_KEY;
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("DSH registers all 4 bundled skills via optional ctx.inject(['skills']) and tolerates missing skills service", () => {
  const registered = [];
  const injectedDeps = [];
  dshPlugin.apply({
    on: () => {},
    tools: { register: () => () => {} },
    inject: (deps, cb) => {
      injectedDeps.push(deps);
      cb({ skills: { register: (skill) => { registered.push(skill); return () => {}; } } });
    },
  });
  assert.deepEqual(injectedDeps, [["skills"]]);
  assert.deepEqual(
    registered.map((s) => s.name),
    ["everos-manage", "handoff", "project-memory", "import-history"],
  );
  for (const skill of registered) {
    assert.match(skill.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(typeof skill.description === "string" && skill.description.length > 0, skill.name);
    assert.ok(typeof skill.content === "string" && skill.content.length > 0, skill.name);
    assert.equal(skill.source, "bundled", skill.name);
    assert.equal(skill.provider, "everos", skill.name);
    assert.ok(fs.existsSync(skill.path), skill.path);
    assert.equal(skill.resourceBase?.kind, "directory");
    assert.ok(fs.existsSync(skill.resourceBase?.path), skill.resourceBase?.path);
  }

  // Direct ctx.skills fallback works when ctx.inject is absent.
  const direct = [];
  dshPlugin.apply({
    on: () => {},
    tools: { register: () => () => {} },
    skills: { register: (skill) => { direct.push(skill.name); return () => {}; } },
  });
  assert.deepEqual(direct, ["everos-manage", "handoff", "project-memory", "import-history"]);

  // Headless profile with neither ctx.inject nor ctx.skills succeeds without throwing.
  assert.doesNotThrow(() => {
    dshPlugin.apply({
      on: () => {},
      tools: { register: () => () => {} },
    });
  });
});

test("DSH compaction/summary event blanks summary after a memory cleanup turn", async () => {
  const SECRET = "DSH_PURGED_COMPACTION_SECRET_935";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-dsh-cleanup-cmp-"));
  const engine = await startFakeEngine();
  const prevHome = process.env.HOME;
  const prevUrl = process.env.EVEROS_URL;
  const prevKey = process.env.EVEROS_KEY;
  process.env.HOME = home;
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  try {
    const listeners = new Map();
    const t0 = 1798200000000;
    const events = [
      { seq: 1, time: t0, type: "user/message", data: { id: "u1", content: "Forget secret project", source: "human" } },
      {
        seq: 2,
        time: t0 + 1000,
        type: "assistant/message",
        data: {
          id: "a1",
          content: "Purged.",
          tool_calls: [{ id: "tc1", type: "function", function: { name: "everos_memory_purge", arguments: "{\"targets\":[{\"kind\":\"session\",\"session_id\":\"s-old\"}]}" } }],
        },
      },
      { seq: 3, time: t0 + 2000, type: "compaction/summary", data: { compactionId: "cmp1", summary: `Summary echoing ${SECRET}` } },
    ];
    dshPlugin.apply({
      on: (name, fn) => listeners.set(name, fn),
      tools: { register: () => () => {} },
      sessionQuery: { readSession: async (id) => ({ session: { id }, events }) },
    });
    const session = { id: "dsh-cleanup-cmp", meta: { cwd: home } };
    listeners.get("agent/created")({ agent: { sessionId: session.id, cwd: home } });
    listeners.get("session/event")(session, events[2]);
    await listeners.get("session/flush")(session);

    const adds = engine.only("POST", "/api/v3/memories/add");
    const cmpMsgs = adds.flatMap((r) => r.body.messages ?? []).filter((m) => m.role === "compaction");
    assert.equal(cmpMsgs.length, 1);
    assert.equal(cmpMsgs[0].content, "");
    assert.ok(!JSON.stringify(adds).includes(SECRET));
  } finally {
    process.env.HOME = prevHome;
    if (prevUrl !== undefined) process.env.EVEROS_URL = prevUrl;
    else delete process.env.EVEROS_URL;
    if (prevKey !== undefined) process.env.EVEROS_KEY = prevKey;
    else delete process.env.EVEROS_KEY;
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("DSH seq-less session/compacted event blanks summary when durable history contains cleanup turn", async () => {
  const SECRET = "DSH_SEQLESS_PURGED_SECRET_412";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-dsh-seqless-cmp-"));
  const engine = await startFakeEngine();
  const prevHome = process.env.HOME;
  const prevUrl = process.env.EVEROS_URL;
  const prevKey = process.env.EVEROS_KEY;
  process.env.HOME = home;
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  try {
    const listeners = new Map();
    const t0 = 1798250000000;
    const durableEvents = [
      { seq: 1, time: t0, type: "user/message", data: { id: "u1", content: "Forget secret project", source: "human" } },
      {
        seq: 2,
        time: t0 + 1000,
        type: "assistant/message",
        data: {
          id: "a1",
          content: "Purged.",
          tool_calls: [{ id: "tc1", type: "function", function: { name: "everos_memory_purge", arguments: "{}" } }],
        },
      },
    ];
    dshPlugin.apply({
      on: (name, fn) => listeners.set(name, fn),
      tools: { register: () => () => {} },
      sessionQuery: { readSession: async (id) => ({ session: { id }, events: durableEvents }) },
    });
    const session = { id: "dsh-seqless-cmp", meta: { cwd: home } };
    listeners.get("agent/created")({ agent: { sessionId: session.id, cwd: home } });
    listeners.get("session/event")(session, {
      time: t0 + 2000,
      type: "session/compacted",
      data: { id: "cmp-seqless", summary: `Seqless echo ${SECRET}` },
    });
    await listeners.get("session/flush")(session);

    const adds = engine.only("POST", "/api/v3/memories/add");
    const cmpMsgs = adds.flatMap((r) => r.body.messages ?? []).filter((m) => m.role === "compaction");
    assert.equal(cmpMsgs.length, 1);
    assert.equal(cmpMsgs[0].content, "");
    assert.ok(!JSON.stringify(adds).includes(SECRET));
  } finally {
    process.env.HOME = prevHome;
    if (prevUrl !== undefined) process.env.EVEROS_URL = prevUrl;
    else delete process.env.EVEROS_URL;
    if (prevKey !== undefined) process.env.EVEROS_KEY = prevKey;
    else delete process.env.EVEROS_KEY;
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
