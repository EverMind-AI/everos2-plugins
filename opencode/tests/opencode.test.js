import { confirmReview } from "../../tests/confirm-review.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EverosPlugin } from "../index.js";
import { buildZodArgs, jsonSchemaToZod } from "../hooks/scripts/lib/zod-schema.js";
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

function makeMinimalZod() {
  const wrap = (kind) => ({
    _kind: kind,
    optional() { return wrap(`${kind}?`); },
    describe(desc) { return { ...this, description: desc }; },
    int() { return wrap("int"); },
  });
  return {
    string: () => wrap("string"),
    number: () => wrap("number"),
    boolean: () => wrap("boolean"),
  };
}

test("OpenCode native plugin against strict fake engine: Zod args, join, repeated recall, upsert, sync, guard", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-"));
  const engine = await startFakeEngine({
    anchors: { [`path=${home}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    searchFn: () => ({
      items: [{
        id: "m1",
        scope: { kind: "project", id: "proj-1" },
        type: "message",
        version: 1,
        content: "OpenCode uses system.transform",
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
    // Without Zod available in host, plugin must omit `tool` rather than expose invalid plain JSON Schema objects
    const noZodPlugin = await EverosPlugin({ directory: home });
    assert.equal(noZodPlugin.tool, undefined);

    // With host Zod available, tools use OpenCode's Zod `args` map (no `parameters`)
    const hostClient = {};
    const plugin = await EverosPlugin({ directory: home, client: hostClient, zod: makeMinimalZod() });
    assert.ok(plugin.tool.everos_join.args.code, "expected Zod args.code");
    assert.equal(plugin.tool.everos_join.parameters, undefined);

    const joinText = await plugin.tool.everos_join.execute({ code: makeInviteCode(engine.url) }, { sessionID: "s1", directory: home });
    await confirmReview(joinText);
    assert.doesNotMatch(joinText, new RegExp(KEY));

    // Repeated identical prompt across separate messages must recall both times
    await plugin["chat.message"]({ sessionID: "s1", messageID: "u1" }, { parts: [{ type: "text", text: "Check the OpenCode deployment checklist" }] });
    const sysOut1 = { system: [] };
    await plugin["experimental.chat.system.transform"]({ sessionID: "s1" }, sysOut1);
    assert.ok(sysOut1.system.some((s) => s.includes("system.transform")));
    const searchesAfterFirst = engine.only("POST", "/api/v3/memories/search").length;

    await plugin["chat.message"]({ sessionID: "s1", messageID: "u2" }, { parts: [{ type: "text", text: "Check the OpenCode deployment checklist" }] });
    const sysOut2 = { system: [] };
    await plugin["experimental.chat.system.transform"]({ sessionID: "s1" }, sysOut2);
    assert.equal(engine.only("POST", "/api/v3/memories/search").length, searchesAfterFirst + 1);

    // Streaming message.updated with sessionID nested under info.sessionID upserts by info.id (no duplicates!)
    await plugin.event({ event: { type: "message.updated", properties: { info: { id: "a1", sessionID: "s1", role: "assistant" }, parts: [{ type: "text", text: "Partial..." }] } } });
    await plugin.event({ event: { type: "message.updated", properties: { info: { id: "a1", sessionID: "s1", role: "assistant" }, parts: [{ type: "text", text: "Final answer via system.transform." }] } } });
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "s1" } } });
    const adds = engine.only("POST", "/api/v3/memories/add");
    assert.ok(adds.length >= 1);
    const assistantMsgs = adds[adds.length - 1].body.messages.filter((m) => m.role === "assistant");
    assert.equal(assistantMsgs.length, 1, "streaming message.updated must upsert, not duplicate");
    assert.equal(assistantMsgs[0].content, "Final answer via system.transform.");

    // everos_project_context must call real MCP tool `navigation` (not collab_project_overview)
    await plugin.tool.everos_project_context.execute({}, { sessionID: "s1", directory: home });
    const mcpCalls = engine.only("POST", "/mcp");
    assert.equal(mcpCalls.at(-1).body.params.name, "navigation");

    // everos_memory_search omits project_id by default (personal-only) and resolves "current" against the session
    await plugin.tool.everos_memory_search.execute({ query: "hello" }, { sessionID: "s1", directory: home });
    const searchPersonal = engine.only("POST", "/mcp").at(-1).body.params;
    assert.equal(searchPersonal.arguments.track, "work");
    assert.equal(searchPersonal.arguments.tier, "medium");
    assert.equal(searchPersonal.name, "memory_search");
    assert.equal("project_id" in searchPersonal.arguments, false);
    await plugin.tool.everos_memory_search.execute({ query: "hello", project_id: "current" }, { sessionID: "s1", directory: home });
    const searchTeam = engine.only("POST", "/mcp").at(-1).body.params;
    assert.equal(searchTeam.name, "memory_search");
    assert.equal(searchTeam.arguments.project_id, "proj-1");
    assert.equal(searchTeam.arguments.caller_session_id, "s1");

    // Explicit sync needs the host's complete history, not the plugin's bounded
    // live buffer. Match OpenCode's real MessageWithParts response shape.
    hostClient.session = { messages: async () => ({ data: adds.at(-1).body.messages.map((message) => ({
      info: { id: message.message_id, role: message.role, time: { created: message.timestamp } },
      parts: [{ type: "text", text: message.content }],
    })) }) };
    await assert.rejects(
      plugin["chat.message"]({ sessionID: "s1", messageID: "cmd-sync" }, { parts: [{ type: "text", text: "/everos:sync" }] }),
      /synced \d+ of \d+ local messages/i,
    );

    // /everos:off stops automatic buffering/recall without blocking explicit MCP tools,
    // while /everos:personal still blocks team tools.
    await assert.rejects(plugin["chat.message"]({ sessionID: "s1", messageID: "cmd-off" }, { parts: [{ type: "text", text: "/everos:off" }] }), /upload is off/);
    const reqsBeforeOff = engine.requests.length;
    await plugin["chat.message"]({ sessionID: "s1", messageID: "u-secret" }, { parts: [{ type: "text", text: "OFF_MODE_SECRET" }] });
    const offSystem = { system: [] };
    await plugin["experimental.chat.system.transform"]({ sessionID: "s1" }, offSystem);
    assert.equal(engine.requests.length, reqsBeforeOff, "off session must not trigger automatic recall");
    assert.match(offSystem.system.join("\n"), /EverOS automatic memory is off for this conversation\. Do not call EverOS tools unless the user explicitly asks\./);
    await plugin["tool.execute.before"]({ sessionID: "s1", tool: "mcp_everos_memory_search" }, { args: { query: "x" } });
    await assert.rejects(plugin["chat.message"]({ sessionID: "s-personal", messageID: "cmd-pers" }, { parts: [{ type: "text", text: "/everos:personal" }] }), /personal/i);
    await assert.rejects(() => plugin["tool.execute.before"]({ sessionID: "s-personal", tool: "mcp_everos_board" }, { args: {} }), /personal mode/);

    await plugin.event({ event: { type: "session.deleted", properties: { sessionID: "s1" } } });

    // Ordinary ToolPart messages still produce a matched call/result pair.
    // Credential/setup messages are excluded as a whole by the shared policy.
    const { toEverosTurnMessages } = await import("../hooks/scripts/lib/generic-turn.js");
    const leakCode = makeInviteCode("https://other-engine.example.com");
    const converted = toEverosTurnMessages(
      [
        { role: "user", content: "Read the deployment checklist", ts: 1730000000000 },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Calling tool." },
            {
              type: "tool",
              callID: "oc_call_1",
              tool: "read_file",
              state: { status: "completed", input: { path: "checklist.md" }, output: "Release checklist" },
            },
          ],
          ts: 1730000000500,
        },
      ],
      { userId: "alice", agentId: "opencode", turnKey: "t-toolpart" },
    );
    assert.equal(converted.length, 3, "user + assistant tool_call + synthetic tool result");
    assert.equal(converted[1].tool_calls[0].function.name, "read_file");
    assert.equal(converted[2].role, "tool");
    assert.equal(converted[2].tool_call_id, "oc_call_1");
    assert.ok(converted[2].timestamp > converted[1].timestamp);
    assert.doesNotMatch(JSON.stringify(converted), /evr-inv-/, "invite codes must be redacted before upload");
    assert.deepEqual(toEverosTurnMessages([
      { role: "user", content: `Join with ${leakCode}` },
      { role: "assistant", content: [{ type: "tool", callID: "join", tool: "everos_join", state: { status: "completed", input: { code: leakCode }, output: "Joined" } }] },
    ], { agentId: "opencode" }), [], "connection setup never enters memory");
    const { redactInviteCodes } = await import("../hooks/scripts/lib/generic-turn.js");
    assert.equal(redactInviteCodes(`received ${leakCode}`), "received [redacted-invite-code]");
  } finally {
    process.env.HOME = prevHome;
    if (prevUrl !== undefined) process.env.EVEROS_URL = prevUrl;
    if (prevKey !== undefined) process.env.EVEROS_KEY = prevKey;
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("OpenCode AgentMemory mode: plugin.json, XML render, before, ledger dedupe, session.compacted reset, fail-closed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-am-"));
  const cfgDir = path.join(home, ".config/everos2");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "plugin.json"), JSON.stringify({ memory: "agent_memory", lang: "en" }));

  const amItems = [
    { id: "n-oc", type: "agent_node", version: 1, content: "OpenCode Support\nAdapt AgentMemory", source: { at: "2026-12-11T08:00:00Z" }, why: { route: "task/new", rank: 1 } },
    { id: "s-oc", type: "state", version: 1, content: "Wired session.compacted boundary", source: { at: "2026-12-11T08:05:00Z" }, why: { route: "state", rank: 2 } },
    { id: "ctx-oc", type: "constraint_context", version: 1, content: "OpenCode Rules", why: { route: "context", rank: 1 } },
    { id: "c-oc", type: "constraint", version: 1, content: "Always keep Zod args optional", source: { at: "2026-12-11T08:00:00Z" }, why: { route: "constraint", rank: 1 } },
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
    const plugin = await EverosPlugin({ directory: home, zod: makeMinimalZod() });

    // Turn 1 recall + idle capture
    await plugin["chat.message"]({ sessionID: "oc-am", messageID: "u1" }, { parts: [{ type: "text", text: "How should OpenCode define tools?" }] });
    const out1 = { system: [] };
    await plugin["experimental.chat.system.transform"]({ sessionID: "oc-am" }, out1);
    assert.ok(out1.system.some((s) => s.includes('<constraints context="OpenCode Rules">')));
    const s1 = engine.only("POST", "/api/v3/memories/search").at(-1).body;
    assert.equal(s1.top_k, 100);
    assert.equal(s1.types.length, 5);
    assert.equal(JSON.parse(s1.query).host, "opencode");

    await plugin.event({ event: { type: "message.updated", properties: { info: { id: "a1", sessionID: "oc-am", role: "assistant" }, parts: [{ type: "text", text: "Use Zod args map." }] } } });
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "oc-am" } } });
    assert.equal(engine.only("POST", "/api/v3/sessions").at(-1).body.mode, "work");
    assert.equal(engine.only("POST", "/api/v3/collab/projects/proj-1/activity").length, 0);

    // Turn 2: `before` populated + ledger deduplicates leaves
    await plugin["chat.message"]({ sessionID: "oc-am", messageID: "u2" }, { parts: [{ type: "text", text: "Next check the streaming upsert" }] });
    const out2 = { system: [] };
    await plugin["experimental.chat.system.transform"]({ sessionID: "oc-am" }, out2);
    const env2 = JSON.parse(engine.only("POST", "/api/v3/memories/search").at(-1).body.query);
    assert.deepEqual(env2.before, [["user", "How should OpenCode define tools?"], ["agent", "Use Zod args map."]]);
    assert.equal(out2.system.some((s) => s.includes("Always keep Zod args optional")), false);

    // session.compacted writes compaction boundary & resets ledger
    await plugin.event({ event: { type: "session.compacted", properties: { sessionID: "oc-am", id: "oc-cmp-1" } } });
    const cmpAdd = engine.only("POST", "/api/v3/memories/add").find((r) => r.body.messages?.some((m) => m.role === "compaction"));
    assert.ok(cmpAdd, "expected compaction boundary written to engine");

    // Turn 3 after compaction re-delivers constraint with compactions=1 and before=[]
    await plugin["chat.message"]({ sessionID: "oc-am", messageID: "u3" }, { parts: [{ type: "text", text: "Remind me the Zod rule again" }] });
    const out3 = { system: [] };
    await plugin["experimental.chat.system.transform"]({ sessionID: "oc-am" }, out3);
    assert.ok(out3.system.some((s) => s.includes("Always keep Zod args optional")));
    const env3 = JSON.parse(engine.only("POST", "/api/v3/memories/search").at(-1).body.query);
    assert.equal(env3.compactions, 1);
    assert.deepEqual(env3.before, []);

    // everos_status reports memory mode & engine capabilities
    const statusText = await plugin.tool.everos_status.execute({}, { sessionID: "oc-am", directory: home });
    assert.match(statusText, /memory=agent_memory/);

    // Corrupt state fails closed on tool.execute.before
    fs.writeFileSync(path.join(home, ".everos2/plugins/opencode/state/oc-am.json"), "{corrupt");
    await assert.rejects(() => plugin["tool.execute.before"]({ sessionID: "oc-am", tool: "everos_memory_search" }, { args: { query: "x" } }));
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

function makeRichZod() {
  const wrap = (node) => ({
    ...node,
    optional() { return wrap({ ...node, isOptional: true }); },
    nullable() { return wrap({ ...node, isNullable: true }); },
    describe(desc) { return wrap({ ...node, description: desc }); },
    int() { return wrap({ ...node, isInt: true }); },
  });
  return {
    string: () => wrap({ kind: "string" }),
    number: () => wrap({ kind: "number" }),
    boolean: () => wrap({ kind: "boolean" }),
    any: () => wrap({ kind: "any" }),
    enum: (values) => wrap({ kind: "enum", values }),
    array: (item) => wrap({ kind: "array", item }),
    object: (shape) => wrap({ kind: "object", shape }),
    union: (options) => wrap({ kind: "union", options }),
    record: (key, val) => wrap({ kind: "record", key, val }),
  };
}

test("OpenCode buildZodArgs converts nested arrays/objects, enums, unions, and records cleanly", async () => {
  const { NATIVE_TOOLS } = await import("../hooks/scripts/lib/native-tools.js");
  const z = makeRichZod();
  const byName = Object.fromEntries(NATIVE_TOOLS.map((t) => [t.name, t]));

  // memory_purge.targets: array of objects with enum + optional ints/strings
  const purgeArgs = buildZodArgs(z, byName.everos_memory_purge.parameters);
  assert.equal(purgeArgs.targets.kind, "array");
  assert.equal(purgeArgs.targets.isOptional, undefined);
  assert.equal(purgeArgs.targets.item.kind, "object");
  assert.equal(purgeArgs.targets.item.shape.kind.kind, "enum");
  assert.deepEqual(purgeArgs.targets.item.shape.kind.values, ["messages", "session", "document"]);
  assert.equal(purgeArgs.targets.item.shape.kind.isOptional, undefined);
  assert.equal(purgeArgs.targets.item.shape.from_seq.kind, "number");
  assert.equal(purgeArgs.targets.item.shape.from_seq.isInt, true);
  assert.equal(purgeArgs.targets.item.shape.from_seq.isOptional, true);
  assert.equal(purgeArgs.dry_run.kind, "boolean");
  assert.equal(purgeArgs.dry_run.isOptional, true);

  // memory_correct.items: required array of objects with required memory_id + optional fields
  const correctArgs = buildZodArgs(z, byName.everos_memory_correct.parameters);
  assert.equal(correctArgs.items.kind, "array");
  assert.equal(correctArgs.items.isOptional, undefined);
  assert.equal(correctArgs.items.item.kind, "object");
  assert.equal(correctArgs.items.item.shape.memory_id.kind, "string");
  assert.equal(correctArgs.items.item.shape.memory_id.isOptional, undefined);
  assert.equal(correctArgs.items.item.shape.expected_version.isInt, true);
  assert.equal(correctArgs.items.item.shape.expected_version.isOptional, true);
  assert.equal(correctArgs.said.isOptional, true);

  // memory_search.project_id (union of string | array<string>) + filters (record) + track (enum)
  const searchArgs = buildZodArgs(z, byName.everos_memory_search.parameters);
  assert.equal(searchArgs.project_id.kind, "union");
  assert.equal(searchArgs.project_id.isOptional, true);
  assert.deepEqual(searchArgs.project_id.options.map((o) => o.kind), ["string", "array"]);
  assert.equal(searchArgs.filters.kind, "record");
  assert.deepEqual(searchArgs.tier.values, ["light", "medium", "heavy"]);
  assert.equal("method" in searchArgs, false);
  assert.equal(searchArgs.track.kind, "enum");
  assert.deepEqual(searchArgs.track.values, ["chat", "work"]);

  // nullable union handling
  const nullable = jsonSchemaToZod(z, { anyOf: [{ type: "string" }, { type: "null" }] });
  assert.equal(nullable.kind, "string");
  assert.equal(nullable.isNullable, true);
});

test("OpenCode plugin entrypoint exports only the plugin factory so OpenCode never invokes helpers", async () => {
  const mod = await import("../index.js");
  const exportedFns = [...new Set(Object.values(mod).filter((v) => typeof v === "function"))];
  assert.deepEqual(exportedFns, [EverosPlugin]);
});

test("OpenCode exposes all consolidated native tools and enforces personal-mode guards", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-parity-"));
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
    const plugin = await EverosPlugin({ directory: home, zod: makeRichZod() });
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
    assert.deepEqual(Object.keys(plugin.tool).sort(), [...expected].sort());

    const ctx = { sessionID: "oc-parity", directory: home };
    await plugin.tool.everos_memory_audit.execute({ contains: "secret" }, ctx);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "memory_audit");

    await plugin.tool.everos_memory_correct.execute({
      items: [{ memory_id: "m1", find: "old", replace_with: "new" }],
      said: "change old to new",
    }, ctx);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "memory_correct");
    assert.deepEqual(engine.only("POST", "/mcp").at(-1).body.params.arguments.items, [{ memory_id: "m1", find: "old", replace_with: "new" }]);

    await plugin.tool.everos_memory_purge.execute({
      targets: [{ kind: "messages", session_id: "s1", from_seq: 1, to_seq: 2 }],
      dry_run: true,
    }, ctx);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "memory_purge");

    await plugin.tool.everos_memory_rule.execute({ action: "list" }, ctx);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "memory_rule");

    await plugin.tool.everos_task.execute({ action: "create", title: "Ship parity", project_id: "proj-1" }, ctx);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "task");
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.arguments.action, "create");

    await plugin.tool.everos_memory_search.execute({ query: "tier check", top_k: 0, tier: "light" }, ctx);
    const searchArgs = engine.only("POST", "/mcp").at(-1).body.params.arguments;
    assert.equal(searchArgs.top_k, 0);
    assert.equal(searchArgs.tier, "light");

    // Personal-mode guard allows confirmed own session read & rule set, denies list/revoke/audit/task
    const { updateState } = await import("../hooks/scripts/lib/state.js");
    const { loadConfig } = await import("../hooks/scripts/lib/config.js");
    updateState(loadConfig().dataDir, "oc-pers", { destination: "personal", engineSessionId: "oc-pers", personalConfirmed: true });
    const pctx = { sessionID: "oc-pers", directory: home };

    const okRead = await plugin.tool.everos_read.execute({ ref: "session:oc-pers" }, pctx);
    assert.doesNotMatch(okRead, /personal mode/);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "read");
    assert.equal(engine.only("POST", "/mcp").at(-1).anchors, undefined);

    const okRule = await plugin.tool.everos_memory_rule.execute({ action: "set", text: "Write in English" }, pctx);
    assert.doesNotMatch(okRule, /personal mode/);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.name, "memory_rule");

    for (const [name, args] of [
      ["everos_read", { ref: "session:other" }],
      ["everos_read", { ref: "wiki:index.md" }],
      ["everos_memory_rule", { action: "list" }],
      ["everos_memory_rule", { action: "revoke", rule_id: "r1" }],
      ["everos_memory_rule", { action: "set", scope_kind: "subject", scope_id: "other-subject", text: "nope" }],
      ["everos_memory_audit", { contains: "x" }],
      ["everos_memory_purge", { targets: [{ kind: "session", session_id: "oc-pers" }] }],
      ["everos_task", { action: "create", title: "Blocked" }],
    ]) {
      const denied = await plugin.tool[name].execute(args, pctx);
      assert.match(denied, /personal mode/, `${name} ${JSON.stringify(args)}`);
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

test("OpenCode session.compacted blanks compaction summary after a memory cleanup turn", async () => {
  const SECRET = "OC_PURGED_COMPACTION_SECRET_713";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-cleanup-cmp-"));
  const engine = await startFakeEngine();
  const prevHome = process.env.HOME;
  const prevUrl = process.env.EVEROS_URL;
  const prevKey = process.env.EVEROS_KEY;
  process.env.HOME = home;
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  try {
    const sid = "oc-cleanup-cmp";
    const t0 = 1798000000000;
    const hostMessages = [
      {
        info: { id: "u1", role: "user", time: { created: t0 } },
        parts: [{ type: "text", text: "Please forget the secret project." }],
      },
      {
        info: { id: "a1", role: "assistant", time: { created: t0 + 1000 } },
        parts: [
          {
            type: "tool",
            callID: "call_purge_1",
            tool: "everos_memory_purge",
            state: { input: { targets: [{ kind: "session", session_id: "s-old" }] }, output: "Purged." },
          },
          { type: "text", text: "Forgotten." },
        ],
      },
      {
        info: { id: "cmp1", role: "assistant", summary: true, finish: "stop", time: { created: t0 + 2000 } },
        parts: [{ type: "text", text: `Summary echoing ${SECRET}` }],
      },
    ];
    const plugin = await EverosPlugin({
      directory: home,
      client: { session: { messages: async () => ({ data: hostMessages }) } },
    });
    await plugin.event({ event: { type: "session.compacted", properties: { sessionID: sid } } });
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

test("OpenCode fallback mode preserves tool parts, skips summary assistant updates, and blanks post-cleanup compaction", async () => {
  const SECRET = "OC_FALLBACK_PURGED_SECRET_519";
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-oc-fb-cmp-"));
  const engine = await startFakeEngine();
  const prevHome = process.env.HOME;
  const prevUrl = process.env.EVEROS_URL;
  const prevKey = process.env.EVEROS_KEY;
  process.env.HOME = home;
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  try {
    const sid = "oc-fb-cmp";
    const plugin = await EverosPlugin({ directory: home });
    await plugin["chat.message"]({ sessionID: sid, messageID: "u1" }, { parts: [{ type: "text", text: "Forget secret X" }] });
    await plugin.event({
      event: {
        type: "message.updated",
        properties: {
          sessionID: sid,
          info: { id: "a1", role: "assistant", time: { created: 1798000100000 } },
          parts: [
            {
              type: "tool",
              callID: "call_fb_1",
              tool: "everos_memory_purge",
              state: { input: { targets: [{ kind: "session", session_id: "s-old" }] }, output: "Purged." },
            },
            { type: "text", text: "Forgotten." },
          ],
        },
      },
    });
    // Summary-flagged assistant update must not leak via message.updated -> session.idle.
    await plugin.event({
      event: {
        type: "message.updated",
        properties: {
          sessionID: sid,
          info: { id: "sum1", role: "assistant", summary: true, time: { created: 1798000101000 } },
          parts: [{ type: "text", text: `Summary echo ${SECRET}` }],
        },
      },
    });
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: sid } } });
    await plugin.event({
      event: {
        type: "session.compacted",
        properties: { sessionID: sid, id: "cmp-fb-1", summary: `Compacted echo ${SECRET}` },
      },
    });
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
