import { confirmReview } from "../../tests/confirm-review.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import everosPiExtension from "../index.js";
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

test("Pi native extension against strict fake engine: join -> recall -> capture -> command -> guard -> shutdown", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-pi-"));
  const engine = await startFakeEngine({
    anchors: { [`path=${home}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    searchFn: () => ({
      items: [{
        id: "m1",
        scope: { kind: "project", id: "proj-1" },
        type: "message",
        version: 1,
        content: "Pi uses systemPromptAppend",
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
    const handlers = new Map();
    const tools = new Map();
    const commands = new Map();
    const pi = {
      on: (ev, fn) => handlers.set(ev, fn),
      registerTool: (def) => tools.set(def.name, def),
      registerCommand: (name, def) => commands.set(name, def),
    };
    everosPiExtension(pi);
    const ctx = { cwd: home, sessionManager: { getSessionId: () => "pi-1" }, ui: { notify: () => {} } };

    const joinTool = tools.get("everos_join");
    assert.ok(joinTool.promptSnippet, "Pi ToolDefinition needs promptSnippet to appear in system prompt");
    const joinRes = await joinTool.execute("tc1", { code: makeInviteCode(engine.url) }, undefined, undefined, ctx);
    assert.deepEqual(joinRes.details, {});
    assert.doesNotMatch(joinRes.content[0].text, new RegExp(KEY));
    await confirmReview(joinRes.content[0].text);

    // Pi agent-loop marks a tool call as error only when execute() throws
    await assert.rejects(() => joinTool.execute("tc-bad", { code: "not-a-valid-code" }, undefined, undefined, ctx));

    const startRes = await handlers.get("before_agent_start")({ prompt: "How does Pi inject context?", systemPrompt: "BASE_PROMPT" }, ctx);
    assert.equal(startRes.systemPromptAppend, undefined, "Pi v0.39+ removed systemPromptAppend");
    assert.match(startRes.systemPrompt, /^BASE_PROMPT/);
    assert.match(startRes.systemPrompt, /systemPrompt/);

    // Fire agent_end and session_shutdown concurrently (as real `pi -p` does) — shutdown must await writeTurn before seal
    const endP = handlers.get("agent_end")(
      {
        messages: [
          { role: "user", content: [{ type: "text", text: "How does Pi inject context?" }] },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Return systemPrompt." },
              { type: "toolCall", id: "tc1", name: "bash", arguments: { cmd: "ls" } },
            ],
          },
          { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "index.js" }] },
        ],
      },
      ctx,
    );
    const shutP = handlers.get("session_shutdown")({}, ctx);
    await Promise.all([endP, shutP]);
    const adds = engine.only("POST", "/api/v3/memories/add");
    assert.ok(adds.length >= 2, "expected turn write followed by seal");
    assert.deepEqual(adds[0].body.messages[1].tool_calls, [
      { id: "tc1", type: "function", function: { name: "bash", arguments: "{\"cmd\":\"ls\"}" } },
    ]);
    assert.equal(adds[0].body.messages[2].role, "tool");
    assert.equal(adds[0].body.messages[2].tool_call_id, "tc1");
    assert.equal(adds.at(-1).body.end_of_session, true, "seal must arrive after turn write");

    // Re-seed one turn so /everos sync has session history (shutdown cleared the previous session's history)
    await handlers.get("agent_end")(
      {
        messages: [
          { role: "user", content: [{ type: "text", text: "Second turn" }] },
          { role: "assistant", content: [{ type: "text", text: "Done." }] },
        ],
      },
      ctx,
    );

    // everos_project_context calls real MCP `navigation` (with session) and everos_read calls MCP `read`
    const navRes = await tools.get("everos_project_context").execute("tc2", {}, undefined, undefined, ctx);
    assert.deepEqual(navRes.details, {});
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "navigation");
    assert.ok(engine.only("POST", "/mcp").at(-1).body.params.arguments.session);

    const readRes = await tools.get("everos_read").execute("tc3", { ref: "wiki:index.md" }, undefined, undefined, ctx);
    assert.deepEqual(readRes.details, {});
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "read");
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.arguments.ref, "wiki:index.md");

    // A live capture buffer cannot prove complete local history. The real Pi
    // host supplies its persisted current branch through SessionManager.
    assert.match(await commands.get("everos").handler("sync", ctx), /history.*unavailable/i);
    const local = engine.only("POST", "/api/v3/memories/add").at(-1).body.messages;
    ctx.sessionManager.getBranch = () => local.map((message) => ({
      type: "message", id: message.message_id, timestamp: new Date(message.timestamp).toISOString(),
      message: { role: message.role, content: message.content, timestamp: message.timestamp },
    }));
    const syncReply = await commands.get("everos").handler("sync", ctx);
    assert.match(syncReply, /synced 2 of 2 local messages/i);

    await commands.get("everos").handler("off", ctx);
    const allowedWhileOff = await handlers.get("tool_call")({ toolName: "mcp_everos_memory_search", input: { query: "x" } }, ctx);
    assert.equal(allowedWhileOff?.block, undefined, "upload off must not block explicit MCP tool calls");
    const personalCtx = { ...ctx, sessionId: "pi-personal-1", sessionManager: { getSessionId: () => "pi-personal-1" } };
    await commands.get("everos").handler("personal", personalCtx);
    const blocked = await handlers.get("tool_call")({ toolName: "mcp_everos_tasks", input: {} }, personalCtx);
    assert.equal(blocked.block, true);

    await handlers.get("session_shutdown")({}, ctx);
  } finally {
    process.env.HOME = prevHome;
    if (prevUrl !== undefined) process.env.EVEROS_URL = prevUrl;
    if (prevKey !== undefined) process.env.EVEROS_KEY = prevKey;
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Pi agent_end survives unreachable engine without unhandled promise rejection", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-pi-offline-"));
  const prevHome = process.env.HOME;
  const prevUrl = process.env.EVEROS_URL;
  const prevKey = process.env.EVEROS_KEY;
  const prevFetch = globalThis.fetch;
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    process.env.HOME = home;
    process.env.EVEROS_URL = "https://unreachable.invalid";
    process.env.EVEROS_KEY = "evk_offline_test";
    globalThis.fetch = async () => {
      throw new Error("simulated transport outage");
    };
    const handlers = new Map();
    everosPiExtension({
      on: (name, fn) => handlers.set(name, fn),
      registerCommand: () => {},
      registerTool: () => {},
    });
    const ctx = { cwd: home, sessionId: "pi-offline-1" };
    await handlers.get("agent_end")(
      {
        messages: [
          { role: "user", content: "ordinary turn", id: "u1" },
          { role: "assistant", content: "ordinary response", id: "a1" },
        ],
      },
      ctx,
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled[0]}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    globalThis.fetch = prevFetch;
    process.env.HOME = prevHome;
    if (prevUrl === undefined) delete process.env.EVEROS_URL;
    else process.env.EVEROS_URL = prevUrl;
    if (prevKey === undefined) delete process.env.EVEROS_KEY;
    else process.env.EVEROS_KEY = prevKey;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Pi AgentMemory mode: plugin.json, XML render, before, ledger dedupe, session_before_compact reset, fail-closed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-pi-am-"));
  const cfgDir = path.join(home, ".config/everos2");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "plugin.json"), JSON.stringify({ memory: "agent_memory", lang: "en" }));

  const amItems = [
    { id: "n-pi", type: "agent_node", version: 1, content: "Pi Extension\nAdapt AgentMemory", source: { at: "2026-12-11T08:00:00Z" }, why: { route: "task/new", rank: 1 } },
    { id: "s-pi", type: "state", version: 1, content: "Tracked compaction in session_before_compact", source: { at: "2026-12-11T08:05:00Z" }, why: { route: "state", rank: 2 } },
    { id: "ctx-pi", type: "constraint_context", version: 1, content: "Pi Rules", why: { route: "context", rank: 1 } },
    { id: "c-pi", type: "constraint", version: 1, content: "Return systemPrompt not systemPromptAppend", source: { at: "2026-12-11T08:00:00Z" }, why: { route: "constraint", rank: 1 } },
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
    const handlers = new Map();
    const tools = new Map();
    const pi = {
      on: (ev, fn) => handlers.set(ev, fn),
      registerTool: (def) => tools.set(def.name, def),
      registerCommand: () => {},
    };
    everosPiExtension(pi);
    const ctx = { cwd: home, sessionManager: { getSessionId: () => "pi-am" }, ui: { notify: () => {} } };

    // Turn 1 recall + agent_end
    const r1 = await handlers.get("before_agent_start")({ prompt: "How should Pi inject memory?", systemPrompt: "BASE" }, ctx);
    assert.match(r1.systemPrompt, /<constraints context="Pi Rules">/);
    assert.match(r1.systemPrompt, /Return systemPrompt not systemPromptAppend/);
    const s1 = engine.only("POST", "/api/v3/memories/search").at(-1).body;
    assert.equal(s1.top_k, 100);
    assert.equal(JSON.parse(s1.query).host, "pi");

    await handlers.get("agent_end")({
      messages: [
        { role: "user", content: [{ type: "text", text: "How should Pi inject memory?" }] },
        { role: "assistant", content: [{ type: "text", text: "Use systemPrompt." }] },
      ],
    }, ctx);
    assert.equal(engine.only("POST", "/api/v3/sessions").at(-1).body.mode, "work");
    assert.equal(engine.only("POST", "/api/v3/collab/projects/proj-1/activity").length, 0);

    // Turn 2: before populated + ledger deduplicates
    const r2 = await handlers.get("before_agent_start")({ prompt: "Continue with tool registration", systemPrompt: "BASE" }, ctx);
    const env2 = JSON.parse(engine.only("POST", "/api/v3/memories/search").at(-1).body.query);
    assert.deepEqual(env2.before, [["user", "How should Pi inject memory?"], ["agent", "Use systemPrompt."]]);
    assert.equal(r2, undefined, "deduplicated leaves skip redundant systemPrompt addition");

    // session_before_compact writes compaction boundary & resets ledger
    await handlers.get("session_before_compact")({ id: "pi-cmp-1" }, ctx);
    const cmpAdd = engine.only("POST", "/api/v3/memories/add").find((r) => r.body.messages?.some((m) => m.role === "compaction"));
    assert.ok(cmpAdd, "expected compaction boundary written on session_before_compact");

    // Turn 3 re-delivers after compaction
    const r3 = await handlers.get("before_agent_start")({ prompt: "What was the Pi injection rule?", systemPrompt: "BASE" }, ctx);
    assert.match(r3.systemPrompt, /Return systemPrompt not systemPromptAppend/);
    assert.equal(JSON.parse(engine.only("POST", "/api/v3/memories/search").at(-1).body.query).compactions, 1);

    // Corrupt state fails closed on tool_call
    fs.writeFileSync(path.join(home, ".everos2/plugins/pi/state/pi-am.json"), "{broken");
    const blocked = await handlers.get("tool_call")({ toolName: "everos_memory_search", input: { query: "x" } }, ctx);
    assert.equal(blocked.block, true);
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

test("Pi retries, compaction and history sync agree on the captured messages", async (t) => {
  const { rememberTurn, readAllMessages, recordCompaction, clearSessionHistory } =
    await import("../hooks/scripts/lib/transcript.js");
  const { toEverosTurnMessages } = await import("../hooks/scripts/lib/generic-turn.js");
  const sid = "pi-checkpoint-history";
  t.after(() => clearSessionHistory(sid));
  const ts = 1797000000000;
  const raw = [{ role: "user", content: "continue", ts }, { role: "assistant", content: "Done.", ts }];
  const turn = rememberTurn(sid, raw, { turnId: "prompt-1" });
  assert.equal(rememberTurn(sid, raw).duplicate, true);
  const captured = toEverosTurnMessages(turn.stamped, { agentId: "pi", turnKey: turn.turnKey });
  const boundary = recordCompaction(sid, { id: "c1", ts, summary: "Finished" });
  const history = await readAllMessages(sid);
  assert.deepEqual(history.slice(0, 2), captured);
  assert.equal(history[2].message_id, boundary.id);
  assert.equal(history[2].timestamp, boundary.ts);

  const short = raw.map(({ role, content }) => ({ role, content }));
  assert.equal(rememberTurn(sid, short).duplicate, false);
  assert.equal(rememberTurn(sid, short).duplicate, false);
  const replay = await readAllMessages(sid);
  assert.equal(new Set(replay.map((m) => m.message_id)).size, 7);
});

test("Pi registers all consolidated native tools and dispatches governance and collab calls", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-pi-parity-"));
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
    everosPiExtension({
      on: () => {},
      registerCommand: () => {},
      registerTool: (def) => tools.set(def.name, def),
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
    const ctx = { cwd: home, sessionManager: { getSessionId: () => "pi-parity" } };
    for (const [toolName, args, expectedMcp] of [
      ["everos_memory_audit", { contains: "token" }, "memory_audit"],
      ["everos_memory_correct", { items: [{ memory_id: "m1", text: "fix" }] }, "memory_correct"],
      ["everos_memory_purge", { targets: [{ kind: "session", session_id: "s1" }], dry_run: true }, "memory_purge"],
      ["everos_memory_rule", { action: "list" }, "memory_rule"],
      ["everos_board", { section: "tasks" }, "board"],
      ["everos_task", { action: "update", id: "t1", status: "in_progress" }, "task"],
    ]) {
      const res = await tools.get(toolName).execute("tc", args, undefined, undefined, ctx);
      assert.deepEqual(res.details, {});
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

test("Pi session_compact blanks compaction summary after a memory cleanup turn", async () => {
  const SECRET = "PI_PURGED_COMPACTION_SECRET_824";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-pi-cleanup-cmp-"));
  const engine = await startFakeEngine();
  const prevHome = process.env.HOME;
  const prevUrl = process.env.EVEROS_URL;
  const prevKey = process.env.EVEROS_KEY;
  process.env.HOME = home;
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  try {
    const handlers = new Map();
    everosPiExtension({
      on: (name, fn) => handlers.set(name, fn),
      registerCommand: () => {},
      registerTool: () => {},
    });
    const t0 = 1798100000000;
    const branch = [
      { id: "e1", type: "message", timestamp: t0, message: { role: "user", content: [{ type: "text", text: "Forget my old credential" }], timestamp: t0 } },
      {
        id: "e2",
        type: "message",
        timestamp: t0 + 1000,
        message: {
          role: "assistant",
          timestamp: t0 + 1000,
          content: [
            { type: "toolCall", id: "tc1", name: "everos_memory_purge", arguments: { targets: [{ kind: "session", session_id: "s-old" }] } },
            { type: "text", text: "Purged." },
          ],
        },
      },
      { id: "c1", type: "compaction", timestamp: t0 + 2000, summary: `Compacted echo ${SECRET}` },
    ];
    const ctx = {
      cwd: home,
      sessionManager: {
        getSessionId: () => "pi-cleanup-cmp",
        getBranch: () => branch,
      },
      ui: { notify: () => {} },
    };
    await handlers.get("session_compact")({}, ctx);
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

test("Pi does not request the session branch while automatic recording is off", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-check-"));
  const before = process.env;
  process.env = { HOME:home, PATH:before.PATH, GIT_CEILING_DIRECTORIES:path.dirname(home), PLUGIN_DATA:home };
  const engine = await startFakeEngine();
  t.after(async () => { process.env = before; await engine.close(); fs.rmSync(home, {recursive:true,force:true}); });
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  const { updateState } = await import("../hooks/scripts/lib/state.js");
  const handlers = new Map();
  everosPiExtension({ on:(k,f) => handlers.set(k,f), registerTool(){}, registerCommand(){} });
  let reads = 0;
  const ctx = { cwd:home, sessionManager:{ getSessionId:() => "test", getBranch:() => { reads++; return []; } } };
  const run = async () => {
    await handlers.get("before_agent_start")({ prompt:"What did we decide about storage yesterday?" }, ctx);
    await handlers.get("agent_end")({ messages:[{ role:"user",content:"test" }] },ctx);
    await handlers.get("session_compact")({},ctx);
  };
  updateState(home, "test", {upload:false});
  await run();
  assert.equal(reads, 0);
  updateState(home, "test", {upload:true});
  await run();
  assert.ok(reads > 0);
});

for (const persisted of [true, false]) {
  test("Pi agent_end retries only the unfinished work with " + (persisted ? "a persisted branch" : "event messages"), async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retry-"));
    const before = process.env;
    const engine = await startFakeEngine();
    t.after(async () => {
      process.env = before;
      await engine.close();
      fs.rmSync(home, { recursive: true, force: true });
    });
    process.env = { HOME: home, PATH: before.PATH, GIT_CEILING_DIRECTORIES: path.dirname(home), PLUGIN_DATA: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
    const handlers = new Map();
    everosPiExtension({ on: (k, f) => handlers.set(k, f), registerTool() {}, registerCommand() {} });
    const id = persisted ? "branch-retry" : "event-retry";
    const raw = (persisted ? ["first", "retry", "later"] : ["retry"]).flatMap((label, index) =>
      ["user", "assistant"].map((role, i) => ({
        role, content: label + "-" + role, id: label + "-" + role, timestamp: 1797000000000 + index * 10 + i,
      })));
    const branch = raw.map(message => ({ id: message.id, type: "message", message }));
    const ctx = { cwd: home, sessionManager: { getSessionId: () => id, getBranch: persisted ? () => branch : undefined } };
    const end = () => handlers.get("agent_end")({ messages: raw }, ctx);
    const posts = () => engine.only("POST", "/api/v3/memories/add").map(r => r.body.messages.map(m => m.message_id));
    const contents = () => engine.sessions.get(id).turns.map(row => row.content);
    engine.setFailAdd(body => body.messages[0]?.content === "retry-user" ? "fail" : undefined);
    await end();
    assert.deepEqual(contents(), persisted ? ["first-user", "first-assistant"] : []);
    const failed = posts().at(-1);
    const attempts = posts().length;
    engine.setFailAdd(null);
    await end();
    assert.deepEqual(posts()[attempts], failed);
    assert.deepEqual(contents(), raw.map(m => m.content));
    await handlers.get("session_shutdown")({}, ctx);
    assert.ok(engine.sessions.get(id).closed_at);
  });
}
