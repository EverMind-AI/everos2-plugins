import { confirmReview } from "../../tests/confirm-review.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

function runScript(script, stdinObj, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "hooks/scripts", script)], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        assert.equal(code, 0, stderr);
        resolve(stdout.trim() ? JSON.parse(stdout) : null);
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.end(JSON.stringify(stdinObj));
  });
}

test("Cursor manifest and hooks.json follow Cursor v1 schema", () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(root, ".cursor-plugin/plugin.json"), "utf8"));
  assert.equal(plugin.name, "everos");
  const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks/hooks.json"), "utf8"));
  assert.equal(hooks.version, 1);
  for (const ev of ["sessionStart", "beforeSubmitPrompt", "preToolUse", "beforeMCPExecution", "stop", "preCompact", "sessionEnd"]) {
    assert.ok(Array.isArray(hooks.hooks[ev]) && hooks.hooks[ev].length > 0, ev);
  }
  const mcp = JSON.parse(fs.readFileSync(path.join(root, "mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers.everos.command, "sh");
});

test("Cursor beforeSubmitPrompt stops unverified handoffs before model submission", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-cursor-handoff-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const input of [{ conversation_id: "no-receipt" }, { generation_id: "not-a-session" }]) {
    const reply = await runScript("recall.js", {
      ...input, hook_event_name: "beforeSubmitPrompt", prompt: "新会话接手", workspace_roots: [home],
    }, { HOME: home, EVEROS_KEY: "", EVEROS_URL: "", EVEROS_AUTH__CLIENT_CONFIG: path.join(home, "client.json") });
    assert.equal(reply.continue, false);
    assert.match(reply.user_message, /未领取/);
    assert.doesNotMatch(reply.user_message, /cursor:\/\//);
    assert.equal(reply.additional_context, undefined);
  }
});

test("Cursor hook contract against strict fake engine: join -> recall -> capture -> guard -> flush", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-cursor-"));
  const engine = await startFakeEngine({
    anchors: { [`path=${fs.realpathSync(home)}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    searchFn: () => ({
      items: [{
        id: "m1",
        scope: { kind: "project", id: "proj-1" },
        type: "message",
        version: 1,
        content: "Cursor uses snake_case additional_context",
        source: { subject: "bob", session: "x", project: "proj-1", at: "2026-11-17T09:00:00Z" },
        why: { route: "bm25", rank: 1 },
      }],
      meta: { truncated: null, degraded: [] },
    }),
  });
  const env = { HOME: home, EVEROS_URL: "", EVEROS_KEY: "" };
  try {
    // 1. Redeem via everos_join MCP tool (never leaks key into tool output)
    const code = makeInviteCode(engine.url);
    const joinOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(root, "mcp.js")], {
        cwd: root,
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (exitCode) => {
        try {
          assert.equal(exitCode, 0, stderr);
          const lines = stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
          resolve(lines.find((m) => m.id === 1));
        } catch (e) {
          reject(e);
        }
      });
      child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "everos_join", arguments: { code } } })}\n`);
    });
    assert.equal(joinOut.result.isError, false);
    assert.doesNotMatch(joinOut.result.content[0].text, new RegExp(KEY));
    await confirmReview(joinOut.result.content[0].text);
    const saved = JSON.parse(fs.readFileSync(path.join(home, ".config/everos2/client.json"), "utf8"));
    assert.equal(saved.subject, "alice");
    assert.equal(fs.existsSync(path.join(home, ".config/everos2/assistants/cursor/client.json")), false);

    // 2. sessionStart outputs snake_case additional_context
    const startOut = await runScript("session-start.js", { conversation_id: "c1", workspace_roots: [home] }, env);
    assert.ok(startOut.additional_context, "expected additional_context");

    // 3. beforeSubmitPrompt recalls memory
    const recOut = await runScript("recall.js", { conversation_id: "c1", text: "What context field does Cursor hook use?", workspace_roots: [home] }, env);
    assert.match(recOut.additional_context, /additional_context/);

    // 4. stop captures REAL Cursor agent-transcripts JSONL format (`{role, message:{content}}` + <user_query> + tool_use), filtering control commands
    const transcript = path.join(home, "cursor-transcript.jsonl");
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({ id: "u0", timestamp: 1730000000000, role: "user", message: { content: [{ type: "text", text: "<timestamp>Fri</timestamp>\n<user_query>\n/everos:status\n</user_query>" }] } }),
        JSON.stringify({ id: "u1", timestamp: 1730000001000, role: "user", message: { content: [{ type: "text", text: "<timestamp>Fri</timestamp>\n<user_query>\nWhat context field does Cursor hook use?\n</user_query>" }] } }),
        JSON.stringify({
          id: "a1",
          timestamp: 1730000002000,
          role: "assistant",
          message: {
            content: [
              { type: "text", text: "Cursor uses additional_context." },
              { type: "tool_use", id: "tc1", name: "read_file", input: { path: "hooks.json" } },
            ],
          },
        }),
      ].join("\n") + "\n",
    );
    await runScript("capture.js", { conversation_id: "c1", workspace_roots: [home], transcript_path: transcript }, env);
    const adds = engine.only("POST", "/api/v3/memories/add");
    assert.ok(adds.length >= 1, "expected strict /memories/add to succeed");
    const sent = adds[adds.length - 1].body.messages;
    assert.equal(sent.length, 2, "control command must be filtered out");
    assert.equal(sent[0].content, "What context field does Cursor hook use?");
    assert.equal(sent[0].timestamp, 1730000001000);
    assert.deepEqual(sent[1].tool_calls, [
      { id: "tc1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"hooks.json\"}" } },
    ]);

    // 5. /everos:off pauses automatic recall/capture without blocking explicit MCP tools, while
    //    /everos:personal denies team MCP tools across all prefix formats + Cursor `mcp_server_name: "everos"` payloads
    const offOut = await runScript("recall.js", { conversation_id: "c1", text: "/everos:off", workspace_roots: [home] }, env);
    assert.equal(offOut.continue, false);
    assert.ok(offOut.user_message);
    for (const payload of [
      { conversation_id: "c1", tool_name: "mcp__everos__memory_search", tool_input: { query: "x" } },
      { conversation_id: "c1", mcp_server_name: "everos", tool_name: "MCP:memory_search", tool_input: { query: "x" } },
    ]) {
      const guardOut = await runScript("tool-guard.js", payload, env);
      assert.equal(guardOut, null, `upload off must not block ${JSON.stringify(payload)}`);
    }
    const persOut = await runScript("recall.js", { conversation_id: "c-personal", text: "/everos:personal", workspace_roots: [home] }, env);
    assert.equal(persOut.continue, false);
    for (const payload of [
      { conversation_id: "c-personal", tool_name: "mcp__everos__board", tool_input: {} },
      { conversation_id: "c-personal", tool_name: "mcp_everos_board", tool_input: {} },
      { conversation_id: "c-personal", tool_name: "MCP:everos:navigation", tool_input: {} },
      { conversation_id: "c-personal", mcp_server_name: "everos", tool_name: "MCP:board", tool_input: {} },
      { conversation_id: "c-personal", hook_event_name: "beforeMCPExecution", mcp_server_name: "everos", tool_name: "navigation", tool_input: "{}" },
    ]) {
      const guardOut = await runScript("tool-guard.js", payload, env);
      assert.equal(guardOut.permission, "deny", `expected personal-mode deny for ${JSON.stringify(payload)}`);
      assert.ok(guardOut.user_message && guardOut.agent_message, "expected snake_case user_message and agent_message");
      assert.equal(guardOut.userMessage, undefined);
      assert.equal(guardOut.agentMessage, undefined);
    }
    // Unrelated shell / third-party MCP tools must emit empty output (NEVER permission:"allow")
    for (const unrelated of [
      { conversation_id: "c-personal", hook_event_name: "preToolUse", tool_name: "run_terminal_cmd", tool_input: { command: "rm -rf /tmp/test" } },
      { conversation_id: "c-personal", hook_event_name: "beforeMCPExecution", mcp_server_name: "github", tool_name: "create_issue", tool_input: "{}" },
    ]) {
      const otherOut = await runScript("tool-guard.js", unrelated, env);
      assert.equal(otherOut, null, `unrelated tool must defer to Cursor approval, never auto-allow: ${JSON.stringify(unrelated)}`);
    }

    // 6. Multi-turn real Cursor transcript without explicit line timestamps:
    //    readLatestTurn MUST match readAllMessages (/everos:sync) timestamps byte-for-byte (no 409)
    //    AND Stop after /everos:on MUST NOT leak a prior private turn.
    const { readAllMessages, readLatestTurn } = await import("../hooks/scripts/lib/transcript.js");
    const tsFreeTranscript = path.join(home, "cursor-no-ts.jsonl");
    fs.writeFileSync(
      tsFreeTranscript,
      [
        JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<user_query>first question</user_query>" }] } }),
        JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "first answer" }] } }),
        JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<user_query>second question</user_query>" }] } }),
        JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "second answer" }] } }),
      ].join("\n") + "\n",
    );
    const allMsgs = await readAllMessages(tsFreeTranscript, { userId: "alice", agentId: "cursor" });
    const latestMsgs = await readLatestTurn(tsFreeTranscript, {}, { userId: "alice", agentId: "cursor" });
    assert.deepEqual(latestMsgs, allMsgs.slice(2), "readLatestTurn and readAllMessages must produce identical IDs and timestamps");

    fs.appendFileSync(
      tsFreeTranscript,
      `${JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<user_query>/everos:on</user_query>" }] } })}\n`,
    );
    const afterOn = await readLatestTurn(tsFreeTranscript, {}, { userId: "alice", agentId: "cursor" });
    assert.deepEqual(afterOn, [], "readLatestTurn after /everos:on must return [] and never leak prior turn");
  } finally {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Cursor AgentMemory mode: plugin.json, work mode, structured XML, before, ledger dedupe, preCompact reset, fail-closed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-cursor-am-"));
  const cfgDir = path.join(home, ".config/everos2");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "plugin.json"), JSON.stringify({ memory: "agent_memory", lang: "zh" }));

  const amItems = [
    { id: "n1", type: "agent_node", version: 1, content: "Cursor Task\nShip AgentMemory", source: { at: "2026-10-26T09:00:00Z" }, why: { route: "task/new", rank: 1 } },
    { id: "s1", type: "state", version: 1, content: "Enabled unified transcript core", source: { at: "2026-10-26T09:05:00Z" }, why: { route: "state", rank: 2 } },
    { id: "ctx1", type: "constraint_context", version: 1, content: "Workflow Rules", why: { route: "context", rank: 1 } },
    { id: "c1", type: "constraint", version: 1, content: "Use tmux &amp; never nohup", source: { at: "2026-10-26T09:00:00Z" }, why: { route: "constraint", rank: 1 } },
  ];
  const engine = await startFakeEngine({
    anchors: { [`path=${fs.realpathSync(home)}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    searchFn: () => ({ items: amItems, meta: { truncated: null, degraded: [] } }),
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
  try {
    // SessionStart probes /status, stays silent on normal active start, and omits team rules in agent_memory mode
    const startOut = await runScript("session-start.js", { conversation_id: "c-am", workspace_roots: [home] }, env);
    assert.ok(engine.only("GET", "/api/v3/status").length >= 1);
    assert.doesNotMatch(startOut.additional_context, /<everos_team_rules>/, "agent_memory mode omits team_rules");

    // Turn 1 recall: sends structured envelope with 5 types, no profile, renders XML
    const r1 = await runScript("recall.js", { conversation_id: "c-am", text: "How should I launch the long experiment?", workspace_roots: [home] }, env);
    assert.match(r1.additional_context, /<states task="Cursor Task">/);
    assert.match(r1.additional_context, /<constraints context="Workflow Rules">/);
    assert.doesNotMatch(r1.additional_context, /&amp;amp;/);
    const s1 = engine.only("POST", "/api/v3/memories/search").at(-1).body;
    assert.equal(s1.track, "work");
    assert.equal(s1.top_k, 100);
    assert.equal(s1.types.length, 5);
    assert.equal(engine.only("GET", "/api/v3/memories?type=profile_item&scope_kind=subject&limit=200").length, 0);
    const env1 = JSON.parse(s1.query);
    assert.equal(env1.agent_memory, 1);
    assert.equal(env1.host, "cursor");
    assert.ok(env1.at);

    // Capture turn 1 (opens session with mode:"work", skips activity in agent_memory mode)
    const transcript = path.join(home, "cursor-am.jsonl");
    fs.writeFileSync(transcript, [
      JSON.stringify({ id: "u1", timestamp: 1730000001000, role: "user", message: { content: [{ type: "text", text: "<user_query>How should I launch the long experiment?</user_query>" }] } }),
      JSON.stringify({ id: "a1", timestamp: 1730000002000, role: "assistant", message: { content: [{ type: "text", text: "Run it in tmux." }] } }),
    ].join("\n") + "\n");
    await runScript("capture.js", { conversation_id: "c-am", workspace_roots: [home], transcript_path: transcript }, env);
    assert.equal(engine.only("POST", "/api/v3/sessions").at(-1).body.mode, "work");
    assert.equal(engine.only("POST", "/api/v3/collab/projects/proj-1/activity").length, 0);

    // Turn 2 recall: carries `before` from turn 1 and deduplicates already-injected leaves
    const r2 = await runScript("recall.js", { conversation_id: "c-am", text: "Continue running the experiment steps", workspace_roots: [home], transcript_path: transcript }, env);
    const env2 = JSON.parse(engine.only("POST", "/api/v3/memories/search").at(-1).body.query);
    assert.deepEqual(env2.before, [["user", "How should I launch the long experiment?"], ["agent", "Run it in tmux."]]);
    assert.equal(r2?.additional_context, undefined, "already-delivered leaves must be deduplicated");

    // preCompact clears ledger so Turn 3 re-delivers the constraint
    await runScript("flush.js", { hook_event_name: "preCompact", conversation_id: "c-am", generation_id: "cmp-1", workspace_roots: [home], transcript_path: transcript }, env);
    const r3 = await runScript("recall.js", { conversation_id: "c-am", text: "Remind me the shell rule after compaction", workspace_roots: [home], transcript_path: transcript }, env);
    assert.match(r3.additional_context, /Use tmux &amp; never nohup/);

    // Corrupt state file fails closed on tool-guard and recall
    const stateFile = path.join(home, ".everos2/plugins/cursor/state/c-am.json");
    fs.writeFileSync(stateFile, "{not-valid-json");
    const guardCorrupt = await runScript("tool-guard.js", { conversation_id: "c-am", tool_name: "mcp__everos__memory_search", tool_input: { query: "x" } }, env);
    assert.equal(guardCorrupt.permission, "deny");
    const rCorrupt = await runScript("recall.js", { conversation_id: "c-am", text: "Should fail closed now", workspace_roots: [home] }, env);
    assert.equal(rCorrupt, null);
  } finally {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Cursor preToolUse enriches service addresses, never echoes invitations, and respects deny", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-cursor-join-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "everos-cursor-repo-"));
  const env = { HOME: home, EVEROS_URL: "", EVEROS_KEY: "" };
  try {
    // A plain service address may use the workspace. An invitation must never
    // be copied into the hook output or enriched with the local Git identity.
    const guardJoin = (event, code) => runScript(
      "tool-guard.js",
      {
        conversation_id: "c-join",
        hook_event_name: event,
        mcp_server_name: "everos",
        tool_name: "MCP:everos_join",
        tool_input: { code },
        workspace_roots: [repo],
      },
      env,
    );
    const address = "https://example.org/everos";
    assert.deepEqual(await guardJoin("preToolUse", address), {
      permission: "allow",
      updated_input: { code: address, cwd: repo },
    });
    assert.equal(await guardJoin("preToolUse", "evr-inv-abc"), null);
    // Cursor beforeMCPExecution does not support updated_input.
    assert.equal(await guardJoin("beforeMCPExecution", address), null);
    assert.equal(await guardJoin("beforeMCPExecution", "evr-inv-abc"), null);

    // Other EverOS tools, unrelated servers, missing explicit cwd, or plugin root emit null
    for (const payload of [
      { conversation_id: "c-join", hook_event_name: "preToolUse", mcp_server_name: "everos", tool_name: "MCP:memory_search", tool_input: { query: "x" }, workspace_roots: [repo] },
      { conversation_id: "c-join", hook_event_name: "preToolUse", mcp_server_name: "github", tool_name: "MCP:everos_join", tool_input: { code: address }, workspace_roots: [repo] },
      { conversation_id: "c-join", hook_event_name: "preToolUse", mcp_server_name: "everos", tool_name: "MCP:everos_join", tool_input: { code: address } },
      { conversation_id: "c-join", hook_event_name: "preToolUse", mcp_server_name: "everos", tool_name: "MCP:everos_join", tool_input: { code: address }, cwd: root },
    ]) {
      const out = await runScript("tool-guard.js", payload, env);
      assert.equal(out, null, `expected null for ${JSON.stringify(payload)}`);
    }

    // 4. /everos:off allows MCP:everos_join (without echoing credentials), while /everos:personal denies it on both events
    await runScript("recall.js", { conversation_id: "c-off", text: "/everos:off", workspace_roots: [repo] }, env);
    for (const ev of ["preToolUse", "beforeMCPExecution"]) {
      const allowed = await runScript(
        "tool-guard.js",
        {
          conversation_id: "c-off",
          hook_event_name: ev,
          mcp_server_name: "everos",
          tool_name: "MCP:everos_join",
          tool_input: { code: "evr-inv-abc" },
          workspace_roots: [repo],
        },
        env,
      );
      assert.equal(allowed, null, `upload off must not deny MCP:everos_join on ${ev}`);
    }
    const { updateState } = await import("../hooks/scripts/lib/state.js");
    updateState(path.join(home, ".everos2/plugins/cursor"), "c-pers", { upload: false, destination: "personal" });
    for (const ev of ["preToolUse", "beforeMCPExecution"]) {
      const denied = await runScript(
        "tool-guard.js",
        {
          conversation_id: "c-pers",
          hook_event_name: ev,
          mcp_server_name: "everos",
          tool_name: "MCP:everos_join",
          tool_input: { code: "evr-inv-abc" },
          workspace_roots: [repo],
        },
        env,
      );
      assert.equal(denied.permission, "deny", `expected personal-mode deny on ${ev}`);
      assert.equal(denied.updated_input, undefined);
    }
    // 5. beforeMCPExecution on memory_audit(project_id="current") omits session/caller_session_id (never prints undefined)
    const realRepo = fs.realpathSync(repo);
    const engine = await startFakeEngine({
      anchors: { [`path=${repo}`]: "proj-audit", [`path=${realRepo}`]: "proj-audit" },
      projectNames: { "proj-audit": "AuditProj" },
    });
    try {
      const boundEnv = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
      const auditTranscript = path.join(home, "cursor-audit.jsonl");
      fs.writeFileSync(
        auditTranscript,
        [
          JSON.stringify({ id: "u1", timestamp: 1730000001000, role: "user", message: { content: [{ type: "text", text: "<user_query>Bind project session</user_query>" }] } }),
          JSON.stringify({ id: "a1", timestamp: 1730000002000, role: "assistant", message: { content: [{ type: "text", text: "Bound." }] } }),
        ].join("\n") + "\n",
      );
      await runScript("capture.js", { conversation_id: "c-audit", workspace_roots: [repo], transcript_path: auditTranscript }, boundEnv);
      const deniedAudit = await runScript(
        "tool-guard.js",
        {
          conversation_id: "c-audit",
          hook_event_name: "beforeMCPExecution",
          mcp_server_name: "everos",
          tool_name: "MCP:memory_audit",
          tool_input: { project_id: "current", contains: "secret" },
          workspace_roots: [repo],
        },
        boundEnv,
      );
      assert.equal(deniedAudit.permission, "deny");
      assert.match(deniedAudit.user_message ?? deniedAudit.agent_message ?? "", /project_id=proj-audit/);
      assert.doesNotMatch(deniedAudit.user_message ?? deniedAudit.agent_message ?? "", /undefined|caller_session_id/);
    } finally {
      await engine.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Cursor capture.js B1 regression: blocks stale /off disk turn, setup-message fallback, and 410-rotated resurrection", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-cursor-b1-"));
  const engine = await startFakeEngine();
  try {
    const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
    const transcript = path.join(home, "cursor-b1.jsonl");

    // 1. Turn 1 happens while /everos:off; /everos:on raises privacyFloor to Turn 1.
    await runScript("recall.js", { conversation_id: "c-off-b1", text: "/everos:off", workspace_roots: [home], transcript_path: transcript }, env);
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({ id: "u-off", timestamp: 1730000100000, role: "user", message: { content: [{ type: "text", text: "<user_query>PRIVATE_OFF_SECRET_111</user_query>" }] } }),
        JSON.stringify({ id: "a-off", timestamp: 1730000101000, role: "assistant", message: { content: [{ type: "text", text: "Private off answer 111" }] } }),
      ].join("\n") + "\n",
    );
    await runScript("recall.js", { conversation_id: "c-off-b1", text: "/everos:on", workspace_roots: [home], transcript_path: transcript }, env);

    // 2. Turn 2 is authorized, NOT yet flushed to disk (diskTurnId is still u-off) -> MUST NOT upload PRIVATE_OFF_SECRET_111
    //    via either capture.js (Stop) OR flush.js (preCompact / sessionEnd).
    await runScript("recall.js", { conversation_id: "c-off-b1", generation_id: "gen-2", text: "Visible post-on prompt", workspace_roots: [home], transcript_path: transcript }, env);
    await runScript("capture.js", { conversation_id: "c-off-b1", generation_id: "gen-2", workspace_roots: [home], transcript_path: transcript }, env);
    await runScript("flush.js", { hook_event_name: "preCompact", conversation_id: "c-off-b1", generation_id: "gen-2", workspace_roots: [home], transcript_path: transcript }, env);
    const addsAfterUnflushed = engine.only("POST", "/api/v3/memories/add");
    for (const req of addsAfterUnflushed) {
      assert.doesNotMatch(JSON.stringify(req.body), /PRIVATE_OFF_SECRET_111/);
    }

    // 3. Turn 3 is a setup/credential-only turn written to disk (filtered to []) -> MUST NOT fall back to Turn 1 via readLatestTurn.
    const setupKey = "evr-key-abcdef1234567890abcdef123456";
    fs.appendFileSync(
      transcript,
      [
        JSON.stringify({ id: "u-setup", timestamp: 1730000105000, role: "user", message: { content: [{ type: "text", text: `<user_query>Here is ${setupKey}</user_query>` }] } }),
      ].join("\n") + "\n",
    );
    const beforeSetupAdds = engine.only("POST", "/api/v3/memories/add").length;
    await runScript("recall.js", { conversation_id: "c-off-b1", generation_id: "gen-3", text: `Here is ${setupKey}`, workspace_roots: [home], transcript_path: transcript }, env);
    await runScript("capture.js", { conversation_id: "c-off-b1", generation_id: "gen-3", workspace_roots: [home], transcript_path: transcript }, env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, beforeSetupAdds, "setup turn must not trigger fallback upload");
    const { readLatestTurn } = await import("../hooks/scripts/lib/transcript.js");
    assert.deepEqual(await readLatestTurn(transcript, {}, { userId: "alice", agentId: "cursor" }), []);

    // 4. Pre-410 committed turn must not resurrect into rotated session S-r2 when next Stop fires before disk flush.
    const t410 = path.join(home, "cursor-410.jsonl");
    fs.writeFileSync(
      t410,
      [
        JSON.stringify({ id: "u-pre410", timestamp: 1730000200000, role: "user", message: { content: [{ type: "text", text: "<user_query>PRE_410_DELETED_SECRET</user_query>" }] } }),
        JSON.stringify({ id: "a-pre410", timestamp: 1730000201000, role: "assistant", message: { content: [{ type: "text", text: "Pre-410 answer" }] } }),
      ].join("\n") + "\n",
    );
    await runScript("recall.js", { conversation_id: "c-410", generation_id: "gen-410-1", text: "PRE_410_DELETED_SECRET", workspace_roots: [home], transcript_path: t410 }, env);
    await runScript("capture.js", { conversation_id: "c-410", generation_id: "gen-410-1", workspace_roots: [home], transcript_path: t410 }, env);
    const before410Adds = engine.only("POST", "/api/v3/memories/add");
    const createdSid = before410Adds.at(-1).body.session_id;
    const before410Count = before410Adds.length;

    const purgeRes = await fetch(`${engine.url}/api/v3/purge`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ id: createdSid }),
    });
    assert.equal(purgeRes.status, 200);
    // B1-1 regression: Turn 2's recall.js runs BEFORE capture.js and rotates engineSessionId to S-r2.
    await runScript("recall.js", { conversation_id: "c-410", generation_id: "gen-410-2", text: "Post-410 new question", workspace_roots: [home], transcript_path: t410 }, env);
    await runScript("capture.js", { conversation_id: "c-410", generation_id: "gen-410-2", workspace_roots: [home], transcript_path: t410 }, env);
    const after410Adds = engine.only("POST", "/api/v3/memories/add").slice(before410Count);
    for (const req of after410Adds) {
      assert.doesNotMatch(JSON.stringify(req.body), /PRE_410_DELETED_SECRET/, "pre-410 committed disk turn must not resurrect into rotated session even after recall rotated");
    }

    // 5. B1-2 regression: disk transcript capture (including assistant reply) MUST keep working
    //    after /everos:personal AND after early /everos:off -> /everos:on before file existed.
    const tEarly = path.join(home, "cursor-early-on.jsonl");
    await runScript("recall.js", { conversation_id: "c-early", text: "/everos:off", workspace_roots: [home], transcript_path: tEarly }, env);
    await runScript("recall.js", { conversation_id: "c-early", text: "/everos:on", workspace_roots: [home], transcript_path: tEarly }, env);
    await runScript("recall.js", { conversation_id: "c-early", generation_id: "gen-e1", text: "How do we deploy?", workspace_roots: [home], transcript_path: tEarly }, env);
    fs.writeFileSync(
      tEarly,
      [
        JSON.stringify({ id: "u-e1", timestamp: 1730000300000, role: "user", message: { content: [{ type: "text", text: "<user_query>How do we deploy?</user_query>" }] } }),
        JSON.stringify({ id: "a-e1", timestamp: 1730000301000, role: "assistant", message: { content: [{ type: "text", text: "Run make deploy-prod." }] } }),
      ].join("\n") + "\n",
    );
    const beforeEarlyCount = engine.only("POST", "/api/v3/memories/add").length;
    await runScript("capture.js", { conversation_id: "c-early", generation_id: "gen-e1", workspace_roots: [home], transcript_path: tEarly }, env);
    const earlyAdds = engine.only("POST", "/api/v3/memories/add").slice(beforeEarlyCount);
    assert.ok(earlyAdds.length >= 1, "disk capture must succeed after early /off -> /on");
    assert.match(JSON.stringify(earlyAdds.at(-1).body), /Run make deploy-prod/);

    // /everos:personal mid-session must also preserve disk capture on the following turn.
    await runScript("recall.js", { conversation_id: "c-early", text: "/everos:personal", workspace_roots: [home], transcript_path: tEarly }, env);
    await runScript("recall.js", { conversation_id: "c-early", generation_id: "gen-e2", text: "Personal follow-up", workspace_roots: [home], transcript_path: tEarly }, env);
    fs.appendFileSync(
      tEarly,
      [
        JSON.stringify({ id: "u-e2", timestamp: 1730000305000, role: "user", message: { content: [{ type: "text", text: "<user_query>Personal follow-up</user_query>" }] } }),
        JSON.stringify({ id: "a-e2", timestamp: 1730000306000, role: "assistant", message: { content: [{ type: "text", text: "Personal assistant reply kept." }] } }),
      ].join("\n") + "\n",
    );
    const beforePersonalCount = engine.only("POST", "/api/v3/memories/add").length;
    await runScript("capture.js", { conversation_id: "c-early", generation_id: "gen-e2", workspace_roots: [home], transcript_path: tEarly }, env);
    const personalAdds = engine.only("POST", "/api/v3/memories/add").slice(beforePersonalCount);
    assert.ok(personalAdds.length >= 1, "disk capture must succeed after /everos:personal");
    assert.match(JSON.stringify(personalAdds.at(-1).body), /Personal assistant reply kept/);
  } finally {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
