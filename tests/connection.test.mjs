import { createClient } from "../codex/hooks/scripts/lib/everos.js";
import { parseCommand } from "../codex/hooks/scripts/lib/command-input.js";
import { confirmShared } from "../codex/hooks/scripts/lib/connection.js";
import { cloudInvite } from "../codex/hooks/scripts/lib/pairing.js";
import { joinUpdatedInput, redeemInvite } from "../codex/hooks/scripts/lib/join.js";
import store from "../codex/hooks/scripts/lib/profile-store.cjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { buildAgentQuery } from "../codex/hooks/scripts/lib/agent-query.js";
import { loadConfig } from "../codex/hooks/scripts/lib/config.js";
import { loadConfig as claudeConfig } from "../claude-code/hooks/scripts/lib/config.js";
import { cloudSettings, onboarding, redemptionRoute } from "../codex/hooks/scripts/lib/connection.js";
import { hasMemoryCleanupCall, isMemoryCleanupTool, isSetupMessage, omitMemoryCleanupTurns } from "../codex/hooks/scripts/lib/credentials.js";
import { scanTranscript as claudeScan, scanToTaggedMessages as claudeScanToTagged, turnToTaggedMessages as claudeTurnToTagged } from "../claude-code/hooks/scripts/lib/transcript.js";
import { scanTranscript as codexScan, scanToTaggedMessages as codexScanToTagged, turnToTaggedMessages as codexTurnToTagged } from "../codex/hooks/scripts/lib/transcript.js";
import { readLatestTurn as cursorReadLatestTurn } from "../cursor/hooks/scripts/lib/transcript.js";
import { writeClientConfig } from "../codex/hooks/scripts/lib/join.js";
import { toEverosTurnMessages } from "../pi/hooks/scripts/lib/generic-turn.js";

function profile(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-connect-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const legacy = path.join(home, ".config", "everos2", "client.json");
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  return { env, legacy };
}

const oss = "http://127.0.0.1:8200";
const gateway = "http://127.0.0.1:8201";

test("bare team codes are private, exact, and use only the configured Cloud", t => {
  const { env } = profile(t);
  env.EVEROS_CLOUD_URL = gateway;
  env.EVEROS_CLOUD_WEB_URL = "http://localhost:8202/everos2";
  const cfg = loadConfig(env);
  const code = "JBSWY3DPEHPK3PXPJBSWY3DPEA";
  assert.equal(cloudInvite(code.toLowerCase(), cfg, env), code);
  assert.ok(isSetupMessage({ content: "Join with " + code }));
  assert.equal(joinUpdatedInput("everos_join", { code }, env.HOME), null);
  assert.equal(cloudInvite(env.EVEROS_CLOUD_WEB_URL.replace("/everos2", "/join/") + code, cfg, env), code);
  assert.equal(cloudInvite("https://example.org/join/" + code, cfg, env), false);
  for (const raw of [code.slice(1), code + "A", "0" + code.slice(1), "try " + code]) {
    assert.equal(cloudInvite(raw, cfg, env), null);
  }
  assert.equal(cloudInvite("abcdef".repeat(4) + "aa", { ...cfg, url: oss }, env), null);
  delete env.EVEROS_CLOUD_WEB_URL;
  assert.equal(cloudInvite(code, cfg, env), false);
});

test("a connection code has the same kind on OSS and Cloud; the configured address determines the route", (t) => {
  const { env } = profile(t);
  const cfg = loadConfig(env);
  const prod = cloudSettings(cfg, env);
  assert.ok(prod.web.startsWith("https://"));
  assert.ok(prod.gateway.startsWith("https://"));
  assert.equal(redemptionRoute(oss, prod.gateway, true), "collab/invites/redeem");
  assert.equal(redemptionRoute(prod.gateway, prod.gateway, true), "connect/redeem");
  assert.equal(redemptionRoute(prod.gateway, prod.gateway, false), "invites/redeem");
  assert.equal(redemptionRoute(prod.gateway + "/other", prod.gateway, true), "collab/invites/redeem");
  fs.writeFileSync(cfg.pluginConfig, JSON.stringify({ cloud_url: gateway }));
  assert.equal(cloudSettings(cfg, env).gateway, gateway);
  assert.ok(!onboarding(cfg, env).includes(prod.web));
  assert.equal(redemptionRoute(prod.gateway, gateway, true), null);
  env.EVEROS_CLOUD_WEB_URL = "http://localhost:8202/everos2";
  assert.doesNotMatch(onboarding(cfg, env), /localhost:8202\/everos2/);
  assert.match(onboarding(cfg, env), /Sign in or register.*invitation or service address/);
  env.EVEROS_CLOUD_URL = "http://untrusted.example.org";
  assert.equal(cloudSettings(cfg, env).gateway, null);
});

test("a single unchanged default is usable without repeating setup", t => {
  const { env, legacy } = profile(t);
  const cfg = loadConfig(env);
  const key = randomBytes(32).toString("hex");
  assert.equal(cfg.clientConfig, legacy);
  writeClientConfig(legacy, { url: oss, key, env, assistant: "codex", authorized: true, expected: cfg.profileSnapshot });
  assert.equal(loadConfig(env).key, key);
  assert.equal(claudeConfig(env).clientConfig, legacy);
  assert.equal(claudeConfig(env).key, key);
  assert.equal(claudeConfig(env).needsApproval, null);
  assert.equal(fs.statSync(legacy).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(legacy + ".approvals/codex", "utf8").includes(key));
});

test("flat profiles survive upgrade and a changed destination still needs consent", async t => {
  const { env, legacy } = profile(t);
  const key = randomBytes(32).toString("hex");
  const entry = { url: gateway, key, subject: "alice", space_id: "team" };
  fs.writeFileSync(legacy, JSON.stringify({...entry, subject:"previous"}));
  assert.equal(loadConfig(env).key, key);
  assert.equal(claudeConfig(env).key, key);
  fs.writeFileSync(legacy, JSON.stringify(entry));
  const before = fs.readFileSync(legacy);
  const cfg = loadConfig(env);
  assert.equal(cfg.key, null);
  assert.equal(claudeConfig(env).key, null);
  assert.ok(!JSON.stringify(cfg).includes(key));
  let calls = 0;
  const accept = async (url, req) => {
    calls++;
    assert.equal(url, gateway + "/api/v3/me");
    assert.equal(req.headers.authorization, "Bearer " + key);
    assert.equal(req.redirect, "error");
    return Response.json({ data: { subject: { id: "alice" } } }, {headers: {"x-everos-space-id":"team"}});
  };
  const code = cfg.needsApproval.slice(0,8);
  assert.equal(parseCommand("everos confirm " + code).name, "confirm");
  assert.equal(parseCommand("> everos confirm " + code), null);
  const blocked = await redeemInvite({rawCode:"cloud", config:cfg, env, fetchImpl:accept});
  assert.equal(blocked.ok, false);
  await confirmShared(cfg, "not-the-code", accept);
  assert.equal(calls, 0);
  for (const [id, space] of [["alice", "wrong"], ["bob", "team"]]) {
    await confirmShared(cfg, code, async () => Response.json({ data: { subject: { id } } },
      { headers: { "x-everos-space-id": space } }));
    assert.equal(loadConfig(env).key, null);
  }
  await confirmShared(cfg, code, accept);
  assert.equal(calls, 1);
  assert.equal(loadConfig(env).key, key);
  assert.equal(claudeConfig(env).key, null);
  assert.deepEqual(fs.readFileSync(legacy), before);
  assert.equal(loadConfig({...env, EVEROS_URL:oss}).key, null);
  for (const change of [{subject:"bob"}, {space_id:"personal"}, {url:oss}, {key:"rotated"}]) {
    fs.writeFileSync(legacy, JSON.stringify({...entry,...change}));
    assert.equal(loadConfig(env).key, null);
    await confirmShared(cfg, code, accept);
    assert.equal(calls, 1);
  }
});

test("independent enrollment pins the host, never overwrites the shared profile", t => {
  const { env, legacy } = profile(t);
  const key = randomBytes(32).toString("hex");
  fs.writeFileSync(legacy, JSON.stringify({url:oss,key,subject:"default"}));
  const local = loadConfig(env, { independent: true });
  assert.equal(local.key, null);
  const extra = randomBytes(32).toString("hex");
  writeClientConfig(local.clientConfig, { url: gateway, key: extra, env, assistant:"codex",
    profile:local.profile, independent:true, expected:local.profileSnapshot, spaceId:"team" });
  assert.equal(loadConfig(env).key, extra);
  assert.equal(loadConfig(env).spaceId, "team");
  assert.equal(claudeConfig(env).url, oss);
  assert.equal(loadConfig({ ...env, EVEROS_PROFILE: "default" }).key, key);
  assert.equal(loadConfig({ ...env, EVEROS_AUTH__CLIENT_CONFIG: legacy }).url, gateway);
  assert.throws(() => loadConfig({ ...env, EVEROS_PROFILE: "work" }, { independent: true }));
  assert.equal(store.load(legacy).profiles.default.key, key);
  assert.throws(() => writeClientConfig(legacy, {url:oss,key,assistant:"codex",profile:local.profile,
    independent:true,expected:local.profileSnapshot}), /changed/);
});

test("legacy per-assistant files remain active unless explicitly bound. Broken pins stop", t => {
  const { env, legacy } = profile(t);
  const old = path.join(path.dirname(legacy), "assistants/codex/client.json");
  fs.mkdirSync(path.dirname(old), {recursive:true});
  fs.writeFileSync(old,JSON.stringify({url:oss,key:"old"}));
  fs.writeFileSync(legacy,JSON.stringify({current:"team",profiles:{team:{url:gateway,key:"team"}}}));
  assert.equal(loadConfig(env).key, "old");
  assert.equal(store.load(legacy).assistants.codex, "codex");
  assert.equal(claudeConfig(env).key, "team");
  store.update(legacy,d=>{d.assistants.codex="team";});
  assert.equal(loadConfig(env).key, "team");
  store.update(legacy,d=>{d.assistants.codex="missing";});
  assert.equal(loadConfig(env).key, null);
  assert.ok(loadConfig(env).profileError);
  fs.writeFileSync(legacy, "{");
  assert.throws(()=>writeClientConfig(legacy,{url:oss,key:"other"}));
  assert.equal(fs.readFileSync(legacy,"utf8"),"{");
});

test("reconnecting a legacy assistant leaves its original file and global default intact", t => {
  const { env, legacy } = profile(t);
  const old = path.join(path.dirname(legacy), "assistants/codex/client.json");
  fs.mkdirSync(path.dirname(old),{recursive:true});
  fs.writeFileSync(old, JSON.stringify({url:oss,key:"prior"}));
  fs.writeFileSync(legacy, JSON.stringify({url:oss,key:"shared"}));
  const cfg = loadConfig(env);
  const original = fs.readFileSync(old);
  writeClientConfig(cfg.clientConfig, { url:gateway,key:"new",globalFile:cfg.globalFile,
    profile:cfg.profile,assistant:"codex",authorized:true,expected:cfg.profileSnapshot,env });
  assert.deepEqual(fs.readFileSync(old),original);
  assert.equal(loadConfig(env).key,"new");
  assert.equal(store.load(legacy).profiles.default.key,"shared");
  assert.equal(claudeConfig(env).key,"shared");
});

test("a stale request cannot publish an answer or start another request after switching", async t => {
  const { env, legacy } = profile(t);
  fs.writeFileSync(legacy,JSON.stringify({default:"a",profiles:{a:{url:oss,key:"one"},b:{url:gateway,key:"two"}},assistants:{codex:"a"}}));
  let count = 0;
  const cfg = loadConfig(env);
  const client = createClient({...cfg,fetchImpl: async () => {
    count++;
    store.update(legacy, data => { data.assistants.codex = "b"; });
    return Response.json({data:{subject:{id:"before"}}});
  }});
  await assert.rejects(client.me(), {code:"CONNECTION_CHANGED"});
  await assert.rejects(client.me(), {code:"CONNECTION_CHANGED"});
  assert.equal(count,1);
  assert.equal(loadConfig(env).key,"two");
});

test("exclude whole onboarding messages from capture, tool results and recall but retain ordinary messages", () => {
  for (const text of [
    "JBSWY3DPEHPK3PXPJBSWY3DPEA",
    "jbswy3dpehpk3pxpjbswy3dpea",
    "https://everos.evermind.ai/join/aaaaaaaaaaaaaaaaaaaaaaaaaa",
    "evr-inv-" + "a".repeat(90),
    "evr-key-" + "x".repeat(60),
    "evk_" + "a".repeat(48),
  ]) {
    const message = "Please set up my assistant with " + text;
    assert.ok(isSetupMessage({ role: "user", content: message }), text);
    assert.equal(buildAgentQuery({ message }), null);
    const packed = buildAgentQuery({ message: "my new task", before: [["user", message], ["user", "retained"]] });
    assert.ok(!packed.includes("Please set up") && packed.includes("retained"));
    const rows = toEverosTurnMessages([
      { role: "user", content: message },
      { role: "assistant", tool_calls: [{ id: "call1", function: { name: "everos_join", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call1", content: "connected" },
      { role: "user", content: "ordinary message" },
    ]);
    assert.deepEqual(rows.map(row => row.content), ["ordinary message"]);
  }
  for (const name of [
    "everos_join",
    "mcp__everos__everos_join",
    "mcp__plugin_everos_everos__everos_join",
    "mcp_everos_everos_everos_join",
  ]) {
    assert.equal(
      isSetupMessage({ role: "assistant", tool_calls: [{ id: "c1", function: { name, arguments: "{}" } }] }),
      true,
      name,
    );
  }
  assert.equal(
    isSetupMessage({ role: "assistant", tool_calls: [{ id: "c1", function: { name: "mcp__other__everos_join", arguments: "{}" } }] }),
    false,
  );
  for (const identifier of [
    "observeCompactionsInRecall",
    "PydanticBaseSettingsSource",
    "canChangeProjectMemberRole",
    "AuthenticationServiceError",
    "consolidateCheckIntervalMs",
    "abcdefghijklmnopqrstuvwxyz",
    "foo_JBSWY3DPEHPK3PXPJBSWY3DPEA_bar",
  ]) {
    const message = "Check " + identifier + " in this module";
    assert.equal(isSetupMessage({ role: "user", content: message }), false, identifier);
    assert.notEqual(buildAgentQuery({ message }), null, identifier);
  }
});

test("memory cleanup turns are omitted across hosts while earlier, later, and memory_search turns continue", async () => {
  for (const name of [
    "memory_audit",
    "memory_purge",
    "memory_correct",
    "memory_correct_batch",
    "mcp__plugin_everos_everos__memory_purge",
    "mcp__everos__memory_audit",
    "everos.memory_correct_batch",
    "everos_memory_audit",
    "everos_memory_correct",
    "everos_memory_correct_batch",
    "everos_memory_purge",
  ]) {
    assert.equal(isMemoryCleanupTool(name), true, name);
  }
  for (const name of [
    "memory_search",
    "mcp__everos__memory_search",
    "everos_memory_search",
    "everos_memory_rule",
    "everos_read",
    "mcp__other__memory_audit",
    "mcp__github__memory_purge",
    "other.memory_audit",
    "raw_read",
    "read",
    "Bash",
  ]) {
    assert.equal(isMemoryCleanupTool(name), false, name);
  }

  // Generic turn converter: turn 1 normal + memory_search, turn 2 cleanup, turn 3 normal
  const genericRows = toEverosTurnMessages([
    { role: "user", content: "find our deployment port" },
    { role: "assistant", tool_calls: [{ id: "s1", function: { name: "mcp__everos__memory_search", arguments: '{"query":"port"}' } }] },
    { role: "tool", tool_call_id: "s1", content: "port 8080" },
    { role: "assistant", content: "It uses port 8080." },
    { role: "user", content: "delete my fatty liver and phone 138-0013-8899" },
    { role: "assistant", tool_calls: [{ id: "p1", function: { name: "mcp__everos__memory_purge", arguments: '{"dry_run":false}' } }] },
    { role: "tool", tool_call_id: "p1", content: "deleted fatty liver" },
    { role: "assistant", content: "Deleted your fatty liver and 138-0013-8899." },
    { role: "user", content: "now let us plan Q3 roadmap" },
    { role: "assistant", content: "Here is the Q3 roadmap." },
  ]);
  const joined = genericRows.map(r => r.content).join("\n");
  assert.ok(joined.includes("deployment port") && joined.includes("port 8080"));
  assert.ok(joined.includes("Q3 roadmap"));
  assert.ok(!joined.includes("fatty liver") && !joined.includes("138-0013-8899"));
  assert.equal(genericRows.some(hasMemoryCleanupCall), false);
  assert.deepEqual(omitMemoryCleanupTurns([{ role: "user", content: "keep" }]).length, 1);

  // Claude Code scan & turn conversion (including cleanup turn split across a compaction)
  const ccEntries = [
    { type: "user", uuid: "u1", promptId: "p1", promptSource: "typed", timestamp: 1000, message: { role: "user", content: "normal turn one" } },
    { type: "assistant", uuid: "a1", promptId: "p1", timestamp: 1001, message: { role: "assistant", content: [{ type: "text", text: "answer one" }] } },
    { type: "user", uuid: "u2", promptId: "p2", promptSource: "typed", timestamp: 2000, message: { role: "user", content: "purge secret phone 138-0013-8899" } },
    { type: "assistant", uuid: "a2", promptId: "p2", timestamp: 2001, message: { role: "assistant", content: [{ type: "tool_use", id: "c2", name: "mcp__everos__memory_audit", input: { contains: "138-0013-8899" } }] } },
    { type: "system", subtype: "compact_boundary", uuid: "cmp1", timestamp: 2002, compactMetadata: {} },
    { type: "assistant", uuid: "a2b", promptId: "p2", timestamp: 2003, message: { role: "assistant", content: [{ type: "text", text: "removed 138-0013-8899" }] } },
    { type: "user", uuid: "u3", promptId: "p3", promptSource: "typed", timestamp: 3000, message: { role: "user", content: "continue work after cleanup" } },
    { type: "assistant", uuid: "a3", promptId: "p3", timestamp: 3001, message: { role: "assistant", content: [{ type: "text", text: "work answer" }] } },
  ];
  const ccScan = claudeScan(ccEntries);
  assert.deepEqual(claudeTurnToTagged(ccScan, "p2", { userId: "alex", agentId: "claude-code" }), []);
  const ccAll = claudeScanToTagged(ccScan, { userId: "alex", agentId: "claude-code", includeCompactions: "none" });
  const ccText = ccAll.map(t => t.message.content).join("\n");
  assert.ok(ccText.includes("normal turn one") && ccText.includes("continue work after cleanup"));
  assert.ok(!ccText.includes("138-0013-8899"));

  // Codex scan & turn conversion
  const cxEntries = [
    { type: "event_msg", timestamp: "2026-12-16T00:00:01Z", payload: { type: "task_started", turn_id: "t1" } },
    { type: "response_item", timestamp: "2026-12-16T00:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "first normal task" }] } },
    { type: "response_item", timestamp: "2026-12-16T00:00:02Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done first" }] } },
    { type: "event_msg", timestamp: "2026-12-16T00:00:03Z", payload: { type: "task_started", turn_id: "t2" } },
    { type: "response_item", timestamp: "2026-12-16T00:00:03Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "delete fatty liver record" }] } },
    { type: "response_item", timestamp: "2026-12-16T00:00:04Z", payload: { type: "function_call", call_id: "fc1", name: "mcp__everos__memory_purge", arguments: '{"dry_run":false}' } },
    { type: "response_item", timestamp: "2026-12-16T00:00:05Z", payload: { type: "function_call_output", call_id: "fc1", output: "purged" } },
    { type: "response_item", timestamp: "2026-12-16T00:00:06Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "deleted fatty liver" }] } },
    { type: "event_msg", timestamp: "2026-12-16T00:00:07Z", payload: { type: "task_started", turn_id: "t3" } },
    { type: "response_item", timestamp: "2026-12-16T00:00:07Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "next topic after purge" }] } },
    { type: "response_item", timestamp: "2026-12-16T00:00:08Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "handled next topic" }] } },
  ];
  const cxScan = codexScan(cxEntries);
  assert.deepEqual(codexTurnToTagged(cxScan, "t2", { userId: "alex", agentId: "codex" }), []);
  const cxAll = codexScanToTagged(cxScan, { userId: "alex", agentId: "codex", includeCompactions: "none" });
  const cxText = cxAll.map(t => t.message.content).join("\n");
  assert.ok(cxText.includes("first normal task") && cxText.includes("next topic after purge"));
  assert.ok(!cxText.includes("fatty liver"));

  // Cursor readLatestTurn must NOT fall back to previous turn or synthetic prompt/response when latest turn is cleanup
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-cleanup-turn-"));
  try {
    const file = path.join(tmpDir, "cursor.jsonl");
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ role: "user", message: { content: "earlier normal work" } }),
        JSON.stringify({ role: "assistant", message: { content: "earlier normal reply" } }),
        JSON.stringify({ role: "user", message: { content: "erase 138-0013-8899 now" } }),
        JSON.stringify({
          role: "assistant",
          message: { content: [{ type: "tool_use", id: "tc1", name: "mcp__everos__memory_purge", input: { dry_run: false } }] },
        }),
        JSON.stringify({ role: "assistant", message: { content: "erased 138-0013-8899" } }),
      ].join("\n") + "\n",
    );
    const latest = await cursorReadLatestTurn(
      file,
      { prompt: "erase 138-0013-8899 now", response: "erased 138-0013-8899" },
      { userId: "alex", agentId: "cursor" },
    );
    assert.deepEqual(latest, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Wrapped MCP calls: Codex code-mode `exec` and Antigravity `call_mcp_tool`
  const wrappedRows = toEverosTurnMessages([
    { role: "user", content: "search project config via codex exec" },
    { role: "assistant", tool_calls: [{ id: "e0", function: { name: "exec", arguments: 'await tools.mcp__everos__memory_search({query:"config"})' } }] },
    { role: "tool", tool_call_id: "e0", content: "config ok" },
    { role: "assistant", content: "Config is ok." },
    { role: "user", content: "purge fatty liver via codex exec" },
    { role: "assistant", tool_calls: [{ id: "e1", function: { name: "exec", arguments: 'await tools.mcp__everos__memory_purge({targets:[],dry_run:false})' } }] },
    { role: "tool", tool_call_id: "e1", content: "purged fatty liver" },
    { role: "assistant", content: "Purged fatty liver." },
    { role: "user", content: "audit phone 138-0013-8899 via agy call_mcp_tool" },
    { role: "assistant", tool_calls: [{ id: "a1", function: { name: "call_mcp_tool", arguments: JSON.stringify({ ServerName: "everos_everos", ToolName: "memory_audit", Arguments: { contains: "138-0013-8899" } }) } }] },
    { role: "tool", tool_call_id: "a1", content: "found 138-0013-8899" },
    { role: "assistant", content: "Found 138-0013-8899." },
    { role: "user", content: "run unit tests for memory_audit" },
    { role: "assistant", tool_calls: [{ id: "sh1", function: { name: "exec_command", arguments: '{"cmd":"pytest tests/contract/test_memory_audit.py"}' } }] },
    { role: "tool", tool_call_id: "sh1", content: "9 passed" },
    { role: "assistant", content: "Tests passed." },
  ]);
  const wrappedText = wrappedRows.map(r => r.content).join("\n");
  assert.ok(wrappedText.includes("search project config") && wrappedText.includes("Tests passed."));
  assert.ok(!wrappedText.includes("fatty liver") && !wrappedText.includes("138-0013-8899"));

  // Round-2 real-host transcript shapes:
  // 1) Cursor CallDynamicTool with camelCase toolName + everos namespace (and foreign namespace preserved)
  // 2) Antigravity short transcript double-JSON-quoted ToolName "\"memory_purge\""
  // 3) Hermes native MCP single-underscore prefix mcp_everos_memory_correct_batch
  const realHostRows = toEverosTurnMessages([
    { role: "user", content: "cursor foreign dynamic tool stays" },
    { role: "assistant", content: [{ type: "tool_use", id: "cd0", name: "CallDynamicTool", input: { namespace: "github", toolName: "memory_purge", arguments: {} } }] },
    { role: "tool", tool_call_id: "cd0", content: "foreign ok" },
    { role: "assistant", content: "Foreign tool kept." },
    { role: "user", content: "cursor purge CURSOR-SECRET-911" },
    { role: "assistant", content: [{ type: "tool_use", id: "cd1", name: "CallDynamicTool", input: { namespace: "everos", toolName: "memory_purge", arguments: { dry_run: false } } }] },
    { role: "tool", tool_call_id: "cd1", content: "purged CURSOR-SECRET-911" },
    { role: "assistant", content: "Purged CURSOR-SECRET-911." },
    { role: "user", content: "agy short transcript AGY-QUOTED-822" },
    { role: "assistant", toolCalls: [{ id: "ag1", name: "call_mcp_tool", arguments: { ServerName: '"everos_everos"', ToolName: '"memory_purge"', Arguments: "{}" } }] },
    { role: "tool", tool_call_id: "ag1", content: "purged AGY-QUOTED-822" },
    { role: "assistant", content: "Purged AGY-QUOTED-822." },
    { role: "user", content: "hermes native prefix HERMES-NATIVE-733" },
    { role: "assistant", tool_calls: [{ id: "hm1", function: { name: "mcp_everos_memory_correct_batch", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "hm1", content: "corrected HERMES-NATIVE-733" },
    { role: "assistant", content: "Corrected HERMES-NATIVE-733." },
    { role: "user", content: "hermes native search stays" },
    { role: "assistant", tool_calls: [{ id: "hm2", function: { name: "mcp_everos_memory_search", arguments: '{"query":"ok"}' } }] },
    { role: "tool", tool_call_id: "hm2", content: "found" },
    { role: "assistant", content: "Search kept." },
  ]);
  const realHostText = realHostRows.map(r => r.content).join("\n");
  assert.ok(realHostText.includes("Foreign tool kept.") && realHostText.includes("Search kept."));
  assert.ok(!realHostText.includes("CURSOR-SECRET-911"));
  assert.ok(!realHostText.includes("AGY-QUOTED-822"));
  assert.ok(!realHostText.includes("HERMES-NATIVE-733"));

  // Round-3 compaction-split & false-positive probes:
  // 1) Claude Code promptId-less cleanup turn split across compaction (both call-before-compaction and call-after-compaction)
  for (const beforeTool of [false, true]) {
    const mid = beforeTool
      ? [
          { type: "system", subtype: "compact_boundary", uuid: "cmp-np", timestamp: 2002, compactMetadata: {} },
          { type: "user", uuid: "sum-np", isCompactSummary: true, timestamp: 2003, message: { role: "user", content: "User wants ORIGINAL_903 erased" } },
          { type: "assistant", uuid: "call-np", timestamp: 2004, message: { role: "assistant", content: [{ type: "tool_use", id: "tc-np", name: "mcp__everos__memory_purge", input: { dry_run: false } }] } },
          { type: "assistant", uuid: "rep-np", timestamp: 2005, message: { role: "assistant", content: [{ type: "text", text: "erased ORIGINAL_903" }] } },
        ]
      : [
          { type: "assistant", uuid: "call-np", timestamp: 2001, message: { role: "assistant", content: [{ type: "tool_use", id: "tc-np", name: "mcp__everos__memory_purge", input: { dry_run: false } }] } },
          { type: "system", subtype: "compact_boundary", uuid: "cmp-np", timestamp: 2002, compactMetadata: {} },
          { type: "user", uuid: "sum-np", isCompactSummary: true, timestamp: 2003, message: { role: "user", content: "User wants ORIGINAL_903 erased" } },
          { type: "assistant", uuid: "rep-np", timestamp: 2004, message: { role: "assistant", content: [{ type: "text", text: "erased ORIGINAL_903" }] } },
        ];
    const npScan = claudeScan([
      { type: "user", uuid: "u1-np", promptSource: "typed", timestamp: 1000, message: { role: "user", content: "FIRST_KEEP" } },
      { type: "assistant", uuid: "a1-np", timestamp: 1001, message: { role: "assistant", content: [{ type: "text", text: "SAVE_OK" }] } },
      { type: "user", uuid: "q-np", promptSource: "typed", timestamp: 2000, message: { role: "user", content: "erase ORIGINAL_903" } },
      ...mid,
      { type: "user", uuid: "u3-np", promptSource: "typed", timestamp: 3000, message: { role: "user", content: "KEEP_TAIL" } },
      { type: "assistant", uuid: "a3-np", timestamp: 3001, message: { role: "assistant", content: [{ type: "text", text: "TAIL_ANSWER" }] } },
    ]);
    const npTagged = claudeScanToTagged(npScan, { userId: "alex", agentId: "claude-code", includeCompactions: "all" });
    assert.ok(!JSON.stringify(npTagged).includes("ORIGINAL_903"), `ccNoPromptId beforeTool=${beforeTool}`);
    assert.deepEqual(
      npTagged.map(t => [t.message.role, t.message.content]),
      [["user", "FIRST_KEEP"], ["assistant", "SAVE_OK"], ["compaction", ""], ["user", "KEEP_TAIL"], ["assistant", "TAIL_ANSWER"]],
    );
  }

  // 2) Claude Code non-everos MCP server (`mcp__other__memory_audit`) is NOT omitted
  const ccOtherScan = claudeScan([
    { type: "user", uuid: "uo1", promptId: "p1", promptSource: "typed", timestamp: 1000, message: { role: "user", content: "KEEP_FOREIGN" } },
    { type: "assistant", uuid: "ao1", timestamp: 1001, message: { role: "assistant", content: [{ type: "tool_use", id: "fo1", name: "mcp__other__memory_audit", input: {} }] } },
    { type: "assistant", uuid: "ao2", timestamp: 1002, message: { role: "assistant", content: [{ type: "text", text: "FOREIGN_OK" }] } },
  ]);
  const ccOtherOut = claudeScanToTagged(ccOtherScan, { userId: "alex", agentId: "claude-code" }).map(t => t.message.content);
  assert.ok(ccOtherOut.includes("KEEP_FOREIGN") && ccOtherOut.includes("FOREIGN_OK"));

  // 3) Codex cleanup turn split across `compacted` (`cxAcross`)
  const cxAcrossScan = codexScan([
    { type: "event_msg", timestamp: "2026-12-16T00:00:01Z", payload: { type: "task_started", turn_id: "p1" } },
    { type: "response_item", timestamp: "2026-12-16T00:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "FIRST_KEEP" }] } },
    { type: "response_item", timestamp: "2026-12-16T00:00:02Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "SAVE_OK" }] } },
    { type: "event_msg", timestamp: "2026-12-16T00:00:03Z", payload: { type: "task_started", turn_id: "p2" } },
    { type: "response_item", timestamp: "2026-12-16T00:00:03Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "erase ORIGINAL_903" }] } },
    { type: "response_item", timestamp: "2026-12-16T00:00:04Z", payload: { type: "function_call", call_id: "fc-a", name: "mcp__everos__memory_purge", arguments: "{}" } },
    { type: "compacted", timestamp: "2026-12-16T00:00:05Z", payload: { replacement_history: [] } },
    { type: "response_item", timestamp: "2026-12-16T00:00:06Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "erased ORIGINAL_903" }] } },
    { type: "event_msg", timestamp: "2026-12-16T00:00:07Z", payload: { type: "task_started", turn_id: "p3" } },
    { type: "response_item", timestamp: "2026-12-16T00:00:07Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "KEEP_TAIL" }] } },
    { type: "response_item", timestamp: "2026-12-16T00:00:08Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "TAIL_ANSWER" }] } },
  ]);
  assert.deepEqual(codexTurnToTagged(cxAcrossScan, "p2", { userId: "alex", agentId: "codex" }), []);
  assert.deepEqual(
    codexTurnToTagged(cxAcrossScan, "p3", { userId: "alex", agentId: "codex", allowedCompactions: new Set(cxAcrossScan.compactions.map(c => c.id)) })
      .map(t => [t.message.role, t.message.content]),
    [["compaction", ""], ["user", "KEEP_TAIL"], ["assistant", "TAIL_ANSWER"]],
  );
  const cxAcrossAll = codexScanToTagged(cxAcrossScan, { userId: "alex", agentId: "codex" });
  assert.ok(!JSON.stringify(cxAcrossAll).includes("ORIGINAL_903"));
  assert.deepEqual(
    cxAcrossAll.map(t => [t.message.role, t.message.content]),
    [["user", "FIRST_KEEP"], ["assistant", "SAVE_OK"], ["compaction", ""], ["user", "KEEP_TAIL"], ["assistant", "TAIL_ANSWER"]],
  );

  // 4) Codex `exec` running shell search `rg mcp__everos__memory_purge src` is NOT omitted, while `tools.mcp__everos__memory_purge(...)` IS omitted
  const codeSearchRows = toEverosTurnMessages([
    { role: "user", content: "Find references to the cleanup tool in source code" },
    { role: "assistant", tool_calls: [{ id: "cs1", function: { name: "exec", arguments: 'text(await tools.exec_command({cmd:"rg mcp__everos__memory_purge src"}))' } }] },
    { role: "tool", tool_call_id: "cs1", content: "simulated output" },
    { role: "assistant", content: "The reference is in tests." },
    { role: "user", content: "preview cleanup SECRET_CODE_EXEC" },
    { role: "assistant", tool_calls: [{ id: "cs2", function: { name: "exec", arguments: "text(await tools.mcp__everos__memory_purge({targets:[],dry_run:true}))" } }] },
    { role: "tool", tool_call_id: "cs2", content: "preview output" },
    { role: "assistant", content: "Preview done SECRET_CODE_EXEC" },
  ]);
  const codeSearchText = codeSearchRows.map(r => r.content).join("\n");
  assert.ok(codeSearchText.includes("Find references to the cleanup tool") && codeSearchText.includes("The reference is in tests."));
  assert.ok(!codeSearchText.includes("SECRET_CODE_EXEC"));
});
