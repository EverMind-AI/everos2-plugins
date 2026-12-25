import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

test("Antigravity manifests match strict schema", () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
  assert.equal(plugin.name, "everos");
  assert.equal(plugin.version, JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version);
  const hooks = JSON.parse(fs.readFileSync(path.join(root, "hooks.json"), "utf8"));
  assert.ok(Array.isArray(hooks["everos-memory"].SessionStart));
  assert.ok(Array.isArray(hooks["everos-memory"].PreInvocation));
  assert.ok(hooks["everos-memory"].PreToolUse[0].matcher);
  assert.ok(Array.isArray(hooks["everos-memory"].Stop));
  const mcp = JSON.parse(fs.readFileSync(path.join(root, "mcp_config.json"), "utf8"));
  assert.equal(mcp.mcpServers.everos.command, "sh");
});

test("Antigravity hooks against strict fake engine: SessionStart, deduplicated PreInvocation, PreToolUse, Stop", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-agy-"));
  const engine = await startFakeEngine({
    anchors: { [`path=${fs.realpathSync(home)}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    searchFn: () => ({
      items: [{
        id: "m1",
        scope: { kind: "project", id: "proj-1" },
        type: "message",
        version: 1,
        content: "Antigravity uses injectSteps",
        source: { subject: "bob", session: "x", project: "proj-1", at: "2026-11-17T09:00:00Z" },
        why: { route: "bm25", rank: 1 },
      }],
      meta: { truncated: null, degraded: [] },
    }),
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
  try {
    // 1. SessionStart returns injectSteps
    const start = await runScript("session-start.js", { conversationId: "conv-1", workspacePaths: [home], cwd: home }, env);
    assert.ok(Array.isArray(start.injectSteps) && start.injectSteps[0].systemMessage.systemMessage);

    // 2. PreInvocation recalls once at turn start (`invocationNum: 0` or proto3-omitted),
    //    skips follow-up tool-loop calls (`invocationNum > 0`) EVEN when `initialNumSteps`
    //    increases after tool calls, deduplicates retries at same `initialNumSteps`, and
    //    recalls again on the next turn (`invocationNum: 0` with new `initialNumSteps`).
    const inv1 = await runScript("recall.js", { conversationId: "conv-1", lastUserInput: "Check the deployment checklist again", initialNumSteps: 1, invocationNum: 0, cwd: home }, env);
    assert.match(inv1.injectSteps[0].systemMessage.systemMessage, /injectSteps/);
    const searchCountBefore = engine.only("POST", "/api/v3/memories/search").length;
    const inv2SameStep = await runScript("recall.js", { conversationId: "conv-1", lastUserInput: "Check the deployment checklist again", initialNumSteps: 1, invocationNum: 0, cwd: home }, env);
    assert.equal(inv2SameStep, null, "retry at same initialNumSteps must be skipped");
    const inv2ToolLoop = await runScript("recall.js", { conversationId: "conv-1", lastUserInput: "Check the deployment checklist again", initialNumSteps: 3, invocationNum: 1, cwd: home }, env);
    assert.equal(inv2ToolLoop, null, "follow-up tool-loop PreInvocation (invocationNum=1) must be skipped even as initialNumSteps increases");
    const inv3ToolLoop = await runScript("recall.js", { conversationId: "conv-1", lastUserInput: "Check the deployment checklist again", initialNumSteps: 7, invocationNum: 2, cwd: home }, env);
    assert.equal(inv3ToolLoop, null, "later tool-loop PreInvocation (invocationNum=2) must also be skipped");
    assert.equal(engine.only("POST", "/api/v3/memories/search").length, searchCountBefore);
    const invNextTurn = await runScript("recall.js", { conversationId: "conv-1", lastUserInput: "Check the deployment checklist again", initialNumSteps: 9, cwd: home }, env);
    assert.match(invNextTurn.injectSteps[0].systemMessage.systemMessage, /injectSteps/, "new turn with omitted proto3 invocationNum (=0) must recall again");
    assert.equal(engine.only("POST", "/api/v3/memories/search").length, searchCountBefore + 1);

    // 3. Stop captures REAL Antigravity transcript.jsonl format (USER_INPUT + SYSTEM_MESSAGE + PLANNER_RESPONSE + GENERIC) deterministically on retry
    const transcript = path.join(home, "transcript.jsonl");
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-11T02:23:31Z",
          content: "<USER_REQUEST>\nHow does Antigravity inject hook steps?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "SYSTEM_SDK",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-11T02:23:31Z",
          content: "<SYSTEM_MESSAGE>hook injected</SYSTEM_MESSAGE>",
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-11T02:23:32Z",
          content: "Checking hooks docs.",
          tool_calls: [{ name: "read_file", args: { Path: "hooks.md" } }],
        }),
        JSON.stringify({
          step_index: 3,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-11T02:23:33Z",
          content: "injectSteps docs content",
        }),
        JSON.stringify({
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-11T02:23:34Z",
          content: "Via injectSteps.",
        }),
      ].join("\n") + "\n",
    );
    const stop = await runScript("capture.js", { conversationId: "conv-1", transcriptPath: transcript, cwd: home, executionNum: 1 }, env);
    assert.equal(stop.decision, "allow");
    const stopRetry = await runScript("capture.js", { conversationId: "conv-1", transcriptPath: transcript, cwd: home, executionNum: 1 }, env);
    assert.equal(stopRetry.decision, "allow");
    const adds = engine.only("POST", "/api/v3/memories/add");
    assert.ok(adds.length >= 2);
    const captured = adds[0].body.messages;
    assert.equal(captured.length, 4, "expected user + assistant tool call + tool result + final assistant reply (SYSTEM_MESSAGE skipped)");
    assert.equal(captured[0].content, "How does Antigravity inject hook steps?");
    assert.equal(captured[0].timestamp, Date.parse("2026-12-11T02:23:31Z"));
    assert.deepEqual(captured[1].tool_calls, [
      { id: "step_2_tc_0", type: "function", function: { name: "read_file", arguments: "{\"Path\":\"hooks.md\"}" } },
    ]);
    assert.equal(captured[2].role, "tool");
    assert.equal(captured[2].tool_call_id, "step_2_tc_0");
    assert.equal(captured[3].content, "Via injectSteps.");
    assert.equal(adds[1].body.messages[0].timestamp, captured[0].timestamp);

    // 4. /everos:off terminates PreInvocation with errorMessage (never systemMessage.metadata which panics agy),
    //    never persists off-mode prompts, injects the off prompt hint without blocking explicit MCP tools,
    //    while /everos:personal enforces team tool denial (including agy's `everos_everos/<tool>` format).
    const off = await runScript("recall.js", { conversationId: "conv-1", lastUserInput: "/everos:off", cwd: home }, env);
    assert.equal(off.terminationBehavior, "terminate");
    assert.ok(off.injectSteps?.[0]?.errorMessage?.userMessage, "expected errorMessage.userMessage on terminate");
    const offHint = await runScript("recall.js", { conversationId: "conv-1", lastUserInput: "SUPER_SECRET_OFF_PROMPT", initialNumSteps: 9, cwd: home }, env);
    assert.match(
      offHint?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "",
      /EverOS automatic memory is off for this conversation\. Do not call EverOS tools unless the user explicitly asks\./,
    );
    const stateFile = path.join(home, ".everos2/plugins/antigravity/state/conv-1.json");
    assert.ok(fs.existsSync(stateFile), "expected real state file on disk");
    assert.doesNotMatch(fs.readFileSync(stateFile, "utf8"), /SUPER_SECRET_OFF_PROMPT/);
    for (const name of ["everos_memory_search", "everos_everos/memory_search"]) {
      const guard = await runScript("tool-guard.js", { conversationId: "conv-1", toolCall: { name, args: { query: "x" } } }, env);
      assert.equal(guard, null, `upload off must not block ${name}`);
    }
    const lazyOffGuard = await runScript(
      "tool-guard.js",
      {
        conversationId: "conv-1",
        toolCall: { name: "call_mcp_tool", args: { ServerName: "everos", ToolName: "memory_search", Arguments: { query: "x" } } },
      },
      env,
    );
    assert.equal(lazyOffGuard, null, "upload off must not block lazy call_mcp_tool targeting everos");
    // /everos:personal denies team MCP tools across all prefix formats + lazy `call_mcp_tool`
    await runScript("recall.js", { conversationId: "conv-personal", lastUserInput: "/everos:personal", cwd: home }, env);
    for (const name of ["mcp_everos_tasks", "MCP:everos:navigation", "everos_everos/board"]) {
      const guard = await runScript("tool-guard.js", { conversationId: "conv-personal", toolCall: { name, args: {} } }, env);
      assert.equal(guard.decision, "deny", `expected personal-mode deny for ${name}`);
    }
    const lazyPersonalGuard = await runScript(
      "tool-guard.js",
      {
        conversationId: "conv-personal",
        toolCall: { name: "call_mcp_tool", args: { ServerName: "everos", ToolName: "board", Arguments: {} } },
      },
      env,
    );
    assert.equal(lazyPersonalGuard.decision, "deny", "expected deny for lazy call_mcp_tool team tool in personal mode");
    // Unrelated lazy MCP server must defer to Antigravity approval policy (empty output, NEVER decision:"allow")
    const otherLazy = await runScript(
      "tool-guard.js",
      {
        conversationId: "conv-personal",
        toolCall: { name: "call_mcp_tool", args: { ServerName: "github", ToolName: "list_prs", Arguments: {} } },
      },
      env,
    );
    assert.equal(otherLazy, null, "unrelated MCP server must emit empty output (deferring to host approval, never decision:'allow')");

    // 5. Re-enabling with /everos:on MUST NOT leak the prior private turn on Stop (Codex #1)
    fs.appendFileSync(
      transcript,
      [
        JSON.stringify({ step_index: 5, type: "USER_INPUT", content: "<USER_REQUEST>\nPRIVATE_SENTINEL\n</USER_REQUEST>", created_at: "2026-12-11T02:24:00Z" }),
        JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", content: "Private reply", created_at: "2026-12-11T02:24:01Z" }),
        JSON.stringify({ step_index: 7, type: "USER_INPUT", content: "<USER_REQUEST>\n/everos:on\n</USER_REQUEST>", created_at: "2026-12-11T02:24:05Z" }),
      ].join("\n") + "\n",
    );
    const onCmd = await runScript("recall.js", { conversationId: "conv-1", lastUserInput: "/everos:on", cwd: home }, env);
    assert.equal(onCmd.terminationBehavior, "terminate");
    const addsBeforeOnStop = engine.only("POST", "/api/v3/memories/add").length;
    await runScript("capture.js", { conversationId: "conv-1", transcriptPath: transcript, cwd: home, executionNum: 9 }, env);
    assert.equal(
      engine.only("POST", "/api/v3/memories/add").length,
      addsBeforeOnStop,
      "Stop after /everos:on must NOT upload the prior private turn",
    );

    // 6. Activity intent and generic-turn message_id must both redact evr-inv-... (Codex #2, DSH F2/F3)
    for (const report of engine.requests.filter((r) => r.path.endsWith("/activity"))) assert.equal("intent" in report.body, false);
    const { toEverosTurnMessages } = await import("../hooks/scripts/lib/generic-turn.js");
    const mapped = toEverosTurnMessages([{ role: "user", content: "evr-inv-aaaaaaaa12345678" }], { turnKey: "t1" });
    assert.equal(mapped.length, 1);
    assert.doesNotMatch(mapped[0].content, /evr-inv-/i);
    assert.doesNotMatch(mapped[0].message_id, /evr-inv-/i);
  } finally {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Antigravity AgentMemory mode: plugin.json, before, CHECKPOINT compaction reset, ledger dedupe, fail-closed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-agy-am-"));
  const cfgDir = path.join(home, ".config/everos2");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "plugin.json"), JSON.stringify({ memory: "agent_memory", lang: "zh" }));

  const amItems = [
    { id: "n-agy", type: "agent_node", version: 1, content: "Antigravity Adapter\nUnify plugins", source: { at: "2026-12-11T08:00:00Z" }, why: { route: "task/new", rank: 1 } },
    { id: "s-agy", type: "state", version: 1, content: "CHECKPOINT maps to compaction", source: { at: "2026-12-11T08:05:00Z" }, why: { route: "state", rank: 2 } },
    { id: "ctx-agy", type: "constraint_context", version: 1, content: "Adapter Guardrails", why: { route: "context", rank: 1 } },
    { id: "c-agy", type: "constraint", version: 1, content: "Never leak raw API keys", source: { at: "2026-12-11T08:00:00Z" }, why: { route: "constraint", rank: 1 } },
  ];
  const engine = await startFakeEngine({
    anchors: { [`path=${fs.realpathSync(home)}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    searchFn: () => ({ items: amItems, meta: { truncated: null, degraded: [] } }),
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
  try {
    await runScript("session-start.js", { conversationId: "conv-am", workspacePaths: [home], cwd: home }, env);
    assert.ok(engine.only("GET", "/api/v3/status").length >= 1);

    const transcript = path.join(home, "transcript.jsonl");
    // Turn 1 recall
    const r1 = await runScript("recall.js", { conversationId: "conv-am", lastUserInput: "How should we handle secrets?", initialNumSteps: 1, invocationNum: 0, cwd: home }, env);
    assert.match(r1.injectSteps[0].systemMessage.systemMessage, /<constraints context="Adapter Guardrails">/);
    assert.match(r1.injectSteps[0].systemMessage.systemMessage, /Never leak raw API keys/);
    const s1 = engine.only("POST", "/api/v3/memories/search").at(-1).body;
    assert.equal(s1.top_k, 100);
    assert.equal(s1.types.length, 5);
    assert.equal(JSON.parse(s1.query).host, "antigravity");

    // Capture Turn 1 from real Antigravity transcript.jsonl
    fs.writeFileSync(transcript, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-11T08:10:00Z", content: "<USER_REQUEST>How should we handle secrets?</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-11T08:10:02Z", content: "Read keys dynamically from env files." }),
    ].join("\n") + "\n");
    await runScript("capture.js", { conversationId: "conv-am", transcriptPath: transcript, cwd: home, executionNum: 1 }, env);
    assert.equal(engine.only("POST", "/api/v3/sessions").at(-1).body.mode, "work");
    assert.equal(engine.only("POST", "/api/v3/collab/projects/proj-1/activity").length, 0);

    // Turn 2 recall carries `before` and deduplicates leaves
    const r2 = await runScript("recall.js", { conversationId: "conv-am", lastUserInput: "Now let us wire the config loader", initialNumSteps: 3, invocationNum: 0, cwd: home, transcriptPath: transcript }, env);
    const env2 = JSON.parse(engine.only("POST", "/api/v3/memories/search").at(-1).body.query);
    assert.deepEqual(env2.before, [["user", "How should we handle secrets?"], ["agent", "Read keys dynamically from env files."]]);
    assert.equal(r2, null, "deduplicated leaves produce no redundant injection");

    // Append native Antigravity CHECKPOINT compaction -> Turn 3 clears ledger and re-delivers constraint!
    fs.appendFileSync(transcript, JSON.stringify({ step_index: 2, type: "CHECKPOINT", created_at: "2026-12-11T08:15:00Z", content: "<CONTEXT_SUMMARY>Summarized prior steps</CONTEXT_SUMMARY>" }) + "\n");
    const r3 = await runScript("recall.js", { conversationId: "conv-am", lastUserInput: "What are the secret guardrails again?", initialNumSteps: 5, invocationNum: 0, cwd: home, transcriptPath: transcript }, env);
    assert.match(r3.injectSteps[0].systemMessage.systemMessage, /Never leak raw API keys/);
    const env3 = JSON.parse(engine.only("POST", "/api/v3/memories/search").at(-1).body.query);
    assert.equal(env3.compactions, 1);
    assert.deepEqual(env3.before, []);

    // Corrupt state file fails closed
    fs.writeFileSync(path.join(home, ".everos2/plugins/antigravity/state/conv-am.json"), "{broken");
    const guardCorrupt = await runScript("tool-guard.js", { conversationId: "conv-am", toolCall: { name: "everos_memory_search", args: { query: "x" } } }, env);
    assert.equal(guardCorrupt.decision, "deny");
  } finally {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Antigravity real CHECKPOINT <summary>, transcript_full.jsonl fallback, and combined USER_INPUT entryIndex", async () => {
  const { readAllMessages, readConversationBefore, scanCompactions } = await import("../hooks/scripts/lib/transcript.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-agy-tr-"));
  try {
    const compactPath = path.join(dir, "transcript.jsonl");
    const fullPath = path.join(dir, "transcript_full.jsonl");

    const fullUser0 = "<USER_REQUEST>\nFull un-truncated user specification with critical constraint: max concurrency is 60.\n</USER_REQUEST>";
    const fullCheckpoint = [
      "# Resuming from a compaction",
      "",
      "You are continuing work on the task described above.",
      "This summary was generated at 2026-12-11T05:37:20Z.",
      "",
      "# User Requests",
      "1. Full un-truncated user specification...",
      "",
      "# Previous Session Summary:",
      "<summary>",
      "## Decisions",
      "- Switched preference from Founders Edition only to clean non-FE cards.",
      "</summary>",
      "",
      "# Conversation Logs",
      "- transcript.jsonl",
    ].join("\n");
    const fullTool = "FULL_TOOL_OUTPUT_FROM_TRANSCRIPT_FULL";

    fs.writeFileSync(
      compactPath,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-11T08:00:00Z",
          truncated_fields: ["content"],
          content: "<USER_REQUEST>\nFull un-trun<truncated 80 bytes>",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-11T08:00:01Z",
          content: "Running check.",
          tool_calls: [{ name: "run_command", args: { CommandLine: "echo hi" } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          created_at: "2026-12-11T08:00:02Z",
          truncated_fields: ["content"],
          content: "FULL_TOOL<truncated 28 bytes>",
        }),
        JSON.stringify({
          step_index: 3,
          type: "CHECKPOINT",
          created_at: "2026-12-11T08:05:00Z",
          truncated_fields: ["content"],
          content: "# Resuming from a compaction\n# User Requests\n<truncated 400 bytes>",
        }),
        JSON.stringify({
          step_index: 4,
          type: "USER_INPUT",
          created_at: "2026-12-11T08:06:00Z",
          content: "<CONTEXT_SUMMARY>Inline summary</CONTEXT_SUMMARY>\n<USER_REQUEST>Post-compaction question</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 5,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-11T08:06:02Z",
          content: "Post-compaction answer",
        }),
      ].join("\n") + "\n",
    );

    fs.writeFileSync(
      fullPath,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-11T08:00:00Z", content: fullUser0 }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-11T08:00:01Z", content: "Running check.", tool_calls: [{ name: "run_command", args: { CommandLine: "echo hi" } }] }),
        JSON.stringify({ step_index: 2, type: "GENERIC", created_at: "2026-12-11T08:00:02Z", content: fullTool }),
        JSON.stringify({ step_index: 3, type: "CHECKPOINT", created_at: "2026-12-11T08:05:00Z", content: fullCheckpoint }),
        JSON.stringify({ step_index: 4, type: "USER_INPUT", created_at: "2026-12-11T08:06:00Z", content: "<CONTEXT_SUMMARY>Inline summary</CONTEXT_SUMMARY>\n<USER_REQUEST>Post-compaction question</USER_REQUEST>" }),
        JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", created_at: "2026-12-11T08:06:02Z", content: "Post-compaction answer" }),
      ].join("\n") + "\n",
    );

    const msgs = await readAllMessages(compactPath);
    assert.equal(msgs[0].content, "Full un-truncated user specification with critical constraint: max concurrency is 60.");
    assert.equal(msgs[2].content, fullTool);
    const ckptMsg = msgs.find((m) => m.role === "compaction" && m.message_id === "cmp_step_3");
    assert.ok(ckptMsg, "expected real CHECKPOINT compaction message");
    assert.match(ckptMsg.content, /Switched preference from Founders Edition only to clean non-FE cards/);
    assert.doesNotMatch(ckptMsg.content, /# Resuming from a compaction/, "compaction boilerplate must be stripped");
    assert.doesNotMatch(ckptMsg.content, /# Conversation Logs/, "conversation logs footer must be stripped");

    // Combined USER_INPUT with <CONTEXT_SUMMARY> + <USER_REQUEST> must keep user turn in `before`
    const scan = await scanCompactions(compactPath);
    const before = await readConversationBefore(compactPath, {
      allowedTurns: ["step_4"],
      allowedTurnsPath: compactPath,
      scan,
    });
    assert.deepEqual(before, [
      ["user", "Post-compaction question"],
      ["agent", "Post-compaction answer"],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity PreToolUse enriches addresses without echoing invitations, normalizes everos_everos, and respects deny", async () => {
  const { normalizeToolName, isEverosToolName } = await import("../hooks/scripts/lib/tool-guard-core.js");
  assert.equal(normalizeToolName("mcp_everos_everos_everos_join"), "everos_join");
  assert.equal(normalizeToolName("mcp_everos_everos_join"), "everos_join");
  assert.equal(normalizeToolName("mcp_everos_everos_everos_status"), "everos_status");
  assert.equal(normalizeToolName("mcp_everos_everos_status"), "everos_status");
  assert.equal(normalizeToolName("mcp_everos_everos_read"), "read");
  assert.equal(normalizeToolName("everos_everos/everos_join"), "everos_join");
  assert.equal(isEverosToolName("github/everos_join"), false);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-agy-join-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "everos-agy-repo-"));
  const env = { HOME: home, EVEROS_URL: "", EVEROS_KEY: "" };
  try {
    const address = "https://example.org/everos";
    const lazy = (code, encode) => runScript(
      "tool-guard.js",
      {
        conversationId: "conv-join",
        workspacePaths: [repo],
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "everos_everos", ToolName: "everos_join", Arguments: encode({ code }) },
        },
      },
      env,
    );
    // Both lazy payload formats and the eager form must keep invitations out
    // of hook output. The non-secret address path still forwards the cwd.
    for (const encode of [(args) => args, JSON.stringify]) {
      assert.deepEqual(await lazy(address, encode), {
        decision: "allow",
        overwrite: { Arguments: encode({ code: address, cwd: repo }) },
      });
      assert.equal(await lazy("evr-inv-abc", encode), null);
    }
    const eager = (code) => runScript(
      "tool-guard.js",
      {
        conversationId: "conv-join",
        cwd: repo,
        toolCall: { name: "everos_everos/everos_join", args: { code } },
      },
      env,
    );
    assert.deepEqual(await eager(address), {
      decision: "allow",
      overwrite: { code: address, cwd: repo },
    });
    assert.equal(await eager("evr-inv-abc"), null);

    // 4. Non-join EverOS tools, unrelated servers, missing explicit cwd, or plugin root emit null
    for (const payload of [
      { conversationId: "conv-join", cwd: repo, toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "read", Arguments: { ref: "x" } } } },
      { conversationId: "conv-join", cwd: repo, toolCall: { name: "call_mcp_tool", args: { ServerName: "github", ToolName: "everos_join", Arguments: { code: address } } } },
      { conversationId: "conv-join", toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "everos_join", Arguments: { code: address } } } },
      { conversationId: "conv-join", cwd: root, toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "everos_join", Arguments: { code: address } } } },
    ]) {
      const out = await runScript("tool-guard.js", payload, env);
      assert.equal(out, null, `expected null for ${JSON.stringify(payload)}`);
    }

    // 5. /everos:off allows everos_everos lazy tools (no credential echo), while /everos:personal denies them without overwrite
    await runScript("recall.js", { conversationId: "conv-off", lastUserInput: "/everos:off", cwd: repo }, env);
    for (const tool of ["everos_join", "read"]) {
      const allowed = await runScript(
        "tool-guard.js",
        {
          conversationId: "conv-off",
          cwd: repo,
          toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: tool, Arguments: { code: "evr-inv-abc" } } },
        },
        env,
      );
      assert.equal(allowed, null, `upload off must not deny everos_everos/${tool}`);
    }
    const { updateState } = await import("../hooks/scripts/lib/state.js");
    updateState(path.join(home, ".everos2/plugins/antigravity"), "conv-pers", { upload: false, destination: "personal" });
    for (const tool of ["everos_join", "board"]) {
      const denied = await runScript(
        "tool-guard.js",
        {
          conversationId: "conv-pers",
          cwd: repo,
          toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: tool, Arguments: { code: "evr-inv-abc" } } },
        },
        env,
      );
      assert.equal(denied.decision, "deny", `expected personal-mode deny for everos_everos/${tool}`);
      assert.equal(denied.overwrite, undefined);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Antigravity capture.js B1 regression: blocks stale /off disk turn, setup-message fallback, and 410-rotated resurrection", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-agy-b1-"));
  const engine = await startFakeEngine();
  try {
    const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
    const transcript = path.join(home, "agy-b1.jsonl");

    // 1. /everos:off -> private turn on disk -> /everos:on
    await runScript("recall.js", { conversationId: "conv-off-b1", lastUserInput: "/everos:off", cwd: home, transcriptPath: transcript }, env);
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({ step_index: 1, source: "USER", type: "USER_INPUT", status: "DONE", created_at: "2026-12-18T01:00:00Z", content: "AGY_PRIVATE_OFF_SECRET_222" }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-18T01:00:01Z", content: "Private reply 222" }),
      ].join("\n") + "\n",
    );
    await runScript("recall.js", { conversationId: "conv-off-b1", lastUserInput: "/everos:on", cwd: home, transcriptPath: transcript }, env);

    // 2. Post-on turn authorized but NOT yet flushed to disk -> MUST NOT upload AGY_PRIVATE_OFF_SECRET_222.
    await runScript("recall.js", { conversationId: "conv-off-b1", lastUserInput: "Safe post-on question", initialNumSteps: 3, cwd: home, transcriptPath: transcript }, env);
    await runScript("capture.js", { conversationId: "conv-off-b1", executionNum: 2, cwd: home, transcriptPath: transcript }, env);
    for (const req of engine.only("POST", "/api/v3/memories/add")) {
      assert.doesNotMatch(JSON.stringify(req.body), /AGY_PRIVATE_OFF_SECRET_222/);
    }

    // 3. Setup/credential-only turn written to disk (filtered to []) -> MUST NOT fall back to private turn via readLatestTurn.
    const setupKey = "evr-key-zyxwvu0987654321zyxwvu098765";
    fs.appendFileSync(
      transcript,
      [
        JSON.stringify({ step_index: 3, source: "USER", type: "USER_INPUT", status: "DONE", created_at: "2026-12-18T01:01:00Z", content: `Use ${setupKey}` }),
      ].join("\n") + "\n",
    );
    const beforeSetupAdds = engine.only("POST", "/api/v3/memories/add").length;
    await runScript("recall.js", { conversationId: "conv-off-b1", lastUserInput: `Use ${setupKey}`, initialNumSteps: 5, cwd: home, transcriptPath: transcript }, env);
    await runScript("capture.js", { conversationId: "conv-off-b1", executionNum: 3, cwd: home, transcriptPath: transcript }, env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, beforeSetupAdds, "setup turn must not trigger fallback upload");
    const { readLatestTurn } = await import("../hooks/scripts/lib/transcript.js");
    assert.deepEqual(await readLatestTurn(transcript, {}, { userId: "alice", agentId: "antigravity" }), []);

    // 4. Pre-410 committed turn must not resurrect into rotated session S-r2 when next Stop fires before disk flush.
    const t410 = path.join(home, "agy-410.jsonl");
    fs.writeFileSync(
      t410,
      [
        JSON.stringify({ step_index: 1, source: "USER", type: "USER_INPUT", status: "DONE", created_at: "2026-12-18T02:00:00Z", content: "AGY_PRE_410_DELETED_SECRET" }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-18T02:00:01Z", content: "Pre-410 reply" }),
      ].join("\n") + "\n",
    );
    await runScript("recall.js", { conversationId: "conv-410", lastUserInput: "AGY_PRE_410_DELETED_SECRET", initialNumSteps: 1, cwd: home, transcriptPath: t410 }, env);
    await runScript("capture.js", { conversationId: "conv-410", executionNum: 1, cwd: home, transcriptPath: t410 }, env);
    const before410Adds = engine.only("POST", "/api/v3/memories/add");
    const createdSid = before410Adds.at(-1).body.session_id;
    const before410Count = before410Adds.length;

    const purgeRes = await fetch(`${engine.url}/api/v3/purge`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ id: createdSid }),
    });
    assert.equal(purgeRes.status, 200);
    // B1-1 regression: Turn 2's PreInvocation (recall.js) rotates engineSessionId to S-r2 BEFORE Stop (capture.js).
    await runScript("recall.js", { conversationId: "conv-410", lastUserInput: "Post-410 fresh prompt", initialNumSteps: 3, cwd: home, transcriptPath: t410 }, env);
    await runScript("capture.js", { conversationId: "conv-410", executionNum: 2, cwd: home, transcriptPath: t410 }, env);
    const after410Adds = engine.only("POST", "/api/v3/memories/add").slice(before410Count);
    for (const req of after410Adds) {
      assert.doesNotMatch(JSON.stringify(req.body), /AGY_PRE_410_DELETED_SECRET/, "pre-410 committed disk turn must not resurrect into rotated session even after recall rotated");
    }

    // 5. B1-2 regression: full disk capture (including PLANNER_RESPONSE) MUST keep working
    //    after early /everos:off -> /everos:on (before transcript exists) AND after /everos:personal.
    const tEarly = path.join(home, "agy-early.jsonl");
    await runScript("recall.js", { conversationId: "conv-early", lastUserInput: "/everos:off", cwd: home, transcriptPath: tEarly }, env);
    await runScript("recall.js", { conversationId: "conv-early", lastUserInput: "/everos:on", cwd: home, transcriptPath: tEarly }, env);
    await runScript("recall.js", { conversationId: "conv-early", lastUserInput: "Explain cache TTL", initialNumSteps: 1, cwd: home, transcriptPath: tEarly }, env);
    fs.writeFileSync(
      tEarly,
      [
        JSON.stringify({ step_index: 1, source: "USER", type: "USER_INPUT", status: "DONE", created_at: "2026-12-18T03:00:00Z", content: "Explain cache TTL" }),
        JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-18T03:00:01Z", content: "TTL is 5 minutes." }),
      ].join("\n") + "\n",
    );
    const beforeEarlyCount = engine.only("POST", "/api/v3/memories/add").length;
    await runScript("capture.js", { conversationId: "conv-early", executionNum: 1, cwd: home, transcriptPath: tEarly }, env);
    const earlyAdds = engine.only("POST", "/api/v3/memories/add").slice(beforeEarlyCount);
    assert.ok(earlyAdds.length >= 1, "AGY disk capture must succeed after early /off -> /on");
    assert.match(JSON.stringify(earlyAdds.at(-1).body), /TTL is 5 minutes/);

    await runScript("recall.js", { conversationId: "conv-early", lastUserInput: "/everos:personal", cwd: home, transcriptPath: tEarly }, env);
    await runScript("recall.js", { conversationId: "conv-early", lastUserInput: "Personal follow-up", initialNumSteps: 3, cwd: home, transcriptPath: tEarly }, env);
    fs.appendFileSync(
      tEarly,
      [
        JSON.stringify({ step_index: 3, source: "USER", type: "USER_INPUT", status: "DONE", created_at: "2026-12-18T03:01:00Z", content: "Personal follow-up" }),
        JSON.stringify({ step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-18T03:01:01Z", content: "Personal planner reply." }),
      ].join("\n") + "\n",
    );
    const beforePersonalCount = engine.only("POST", "/api/v3/memories/add").length;
    await runScript("capture.js", { conversationId: "conv-early", executionNum: 2, cwd: home, transcriptPath: tEarly }, env);
    const personalAdds = engine.only("POST", "/api/v3/memories/add").slice(beforePersonalCount);
    assert.ok(personalAdds.length >= 1, "AGY disk capture must succeed after /everos:personal");
    assert.match(JSON.stringify(personalAdds.at(-1).body), /Personal planner reply/);
  } finally {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
