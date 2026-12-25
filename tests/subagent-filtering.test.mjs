import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { KEY, deadUrl, startFakeEngine } from "../claude-code/tests/helpers/fake-engine.js";
import { EverosPlugin } from "../opencode/index.js";
import * as dshPlugin from "../dsh/index.js";
import everosPiExtension from "../pi/index.js";
import { parseTranscript as parseWorkBuddyTranscript } from "../workbuddy/hooks/scripts/lib/transcript.js";
import { readWorkBuddySnapshot, workBuddyMetadata } from "../adapters/hosts/workbuddy/history.mjs";
import {
  discoverDsh,
  discoverHermes,
  hermesStamp,
  opencodeStamp,
  readCursorSnapshot,
  readHermesSnapshot,
  readOpenCodeSnapshot,
} from "../adapters/hosts/history/sources.mjs";
import { flashFile } from "../qwenwork/hooks/scripts/lib/flash.mjs";
import { connectionKey, readStateDetail, recordSubagentBridgeCall, writeState } from "../infra/state.js";
import { forCurrentConnection } from "../core/history/sync-history.js";
import { authorizeTool, effectiveToolState, toolPrivacySnapshot } from "../claude-code/hooks/scripts/lib/tool-access.js";
import { projectToolInput } from "../claude-code/hooks/scripts/lib/project-tools.js";
import { invokeSessionTool } from "../core/tools/invoke.js";

const pluginsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sqlite = process.getBuiltinModule?.("node:sqlite");
const sqliteOpts = { skip: !sqlite && "SQLite unavailable" };
let hasSqliteCli = false;
try {
  execFileSync("sqlite3", ["--version"], { stdio: "ignore", timeout: 1000 });
  hasSqliteCli = true;
} catch { /* sqlite3 CLI unavailable */ }
const sqliteCliOpts = { skip: !hasSqliteCli && "sqlite3 CLI unavailable" };

function isolateProcessEnv(t, home, engine) {
  const prev = {
    HOME: process.env.HOME,
    EVEROS_URL: process.env.EVEROS_URL,
    EVEROS_KEY: process.env.EVEROS_KEY,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
    CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA,
  };
  process.env.HOME = home;
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  delete process.env.PLUGIN_DATA;
  delete process.env.CLAUDE_PLUGIN_DATA;
  t.after(async () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
}

function runHostScript(host, script, stdinObj, env) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    for (const [k, v] of Object.entries(env ?? {})) {
      if (v === undefined) delete childEnv[k];
    }
    delete childEnv.PLUGIN_DATA;
    delete childEnv.CLAUDE_PLUGIN_DATA;
    const child = spawn(process.execPath, [path.join(pluginsRoot, host, "hooks/scripts", script)], {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        assert.equal(code, 0, `${host}/${script} failed: ${stderr}`);
        assert.equal(stderr.includes("[everos:"), false, `${host}/${script} threw inside fail-open hook: ${stderr}`);
        resolve(stdout.trim() ? JSON.parse(stdout) : null);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(stdinObj));
  });
}

function stateFilesIn(home) {
  const pluginsDir = path.join(home, ".everos2/plugins");
  if (!fs.existsSync(pluginsDir)) return [];
  const found = [];
  for (const host of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!host.isDirectory()) continue;
    const stateDir = path.join(pluginsDir, host.name, "state");
    if (!fs.existsSync(stateDir)) continue;
    for (const file of fs.readdirSync(stateDir)) {
      if (file.endsWith(".json")) found.push(`${host.name}/${file}`);
    }
  }
  return found.sort();
}

test("Claude Code hooks skip subagent sessions (agent_id / subagent_id / parent_session_id) with zero engine or state writes", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-cc-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  t.after(async () => {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
  const transcriptPath = path.join(home, "sub-cc.jsonl");
  const now = new Date().toISOString();
  fs.writeFileSync(transcriptPath, [
    JSON.stringify({ type: "user", uuid: "u1", promptId: "p1", promptSource: "typed", isSidechain: false, timestamp: now, message: { role: "user", content: "Inspect the authentication service thoroughly" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", requestId: "r1", isSidechain: false, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "Subagent answer." }] } }),
  ].join("\n") + "\n");

  const subPayload = { session_id: "cc-sub-1", agent_id: "subagent-42", cwd: workspace, prompt: "Inspect the authentication service thoroughly", prompt_id: "p1", transcript_path: transcriptPath };
  assert.equal(await runHostScript("claude-code", "session-start.js", subPayload, env), null);
  assert.equal(await runHostScript("claude-code", "recall.js", subPayload, env), null);
  assert.equal(await runHostScript("claude-code", "capture.js", subPayload, env), null);
  assert.equal(await runHostScript("claude-code", "flush.js", { ...subPayload, hook_event_name: "SessionEnd" }, env), null);

  const pageFile = path.join(home, "report.html");
  fs.writeFileSync(pageFile, "<html><title>Subagent page</title></html>");
  assert.equal(await runHostScript("claude-code", "artifact.js", {
    session_id: "cc-sub-1", subagent_id: "sub-99", cwd: workspace,
    tool_name: "Artifact", tool_input: { action: "publish", file_path: pageFile },
    tool_response: "https://claude.ai/artifact/abc123",
  }, env), null);

  // Subagent transcript under subagents/agent-*.jsonl even without agent_id on stdin
  const subDir = path.join(home, "subagents");
  fs.mkdirSync(subDir, { recursive: true });
  const subTranscript = path.join(subDir, "agent-abc123.jsonl");
  fs.writeFileSync(subTranscript, [
    JSON.stringify({ type: "user", uuid: "su1", promptId: "sp1", promptSource: "typed", isSidechain: true, timestamp: now, message: { role: "user", content: "Inspect subagent path without agent_id" } }),
    JSON.stringify({ type: "assistant", uuid: "sa1", requestId: "sr1", isSidechain: true, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "Subagent path answer." }] } }),
  ].join("\n") + "\n");
  const subPathPayload = { session_id: "cc-sub-path", cwd: workspace, prompt: "Inspect subagent path without agent_id", prompt_id: "sp1", transcript_path: subTranscript };
  assert.equal(await runHostScript("claude-code", "session-start.js", subPathPayload, env), null);
  assert.equal(await runHostScript("claude-code", "recall.js", subPathPayload, env), null);
  assert.equal(await runHostScript("claude-code", "capture.js", subPathPayload, env), null);
  assert.equal(await runHostScript("claude-code", "flush.js", { ...subPathPayload, hook_event_name: "SessionEnd" }, env), null);
  assert.equal(await runHostScript("claude-code", "artifact.js", {
    session_id: "cc-sub-path", cwd: workspace, transcript_path: subTranscript,
    tool_name: "Artifact", tool_input: { action: "publish", file_path: pageFile },
    tool_response: "https://claude.ai/artifact/subpath1",
  }, env), null);

  // Non-line-1 isSidechain:true (line 1 is queue-operation without isSidechain)
  const queueSideTranscript = path.join(home, "queue-side.jsonl");
  fs.writeFileSync(queueSideTranscript, [
    JSON.stringify({ type: "queue-operation", operation: "add", sessionId: "cc-sub-q" }),
    JSON.stringify({ type: "user", uuid: "qu1", promptId: "qp1", promptSource: "typed", isSidechain: true, timestamp: now, message: { role: "user", content: "Sidechain after queue-operation" } }),
    JSON.stringify({ type: "assistant", uuid: "qa1", requestId: "qr1", isSidechain: true, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "Sidechain reply." }] } }),
  ].join("\n") + "\n");
  const queueSidePayload = { session_id: "cc-sub-q", cwd: workspace, prompt: "Sidechain after queue-operation", prompt_id: "qp1", transcript_path: queueSideTranscript };
  assert.equal(await runHostScript("claude-code", "session-start.js", queueSidePayload, env), null);
  assert.equal(await runHostScript("claude-code", "recall.js", queueSidePayload, env), null);
  assert.equal(await runHostScript("claude-code", "capture.js", queueSidePayload, env), null);

  assert.equal(engine.requests.length, 0, "subagent hooks must make zero engine requests");
  assert.deepEqual(stateFilesIn(home), [], "subagent hooks must not create session state files");

  // Ancestor directory named `subagents` (e.g. custom CLAUDE_CONFIG_DIR) must NOT
  // falsely classify a normal primary transcript as a subagent.
  const ancestorDir = path.join(home, "subagents/.claude/projects/-demo");
  fs.mkdirSync(ancestorDir, { recursive: true });
  const ancestorPrimaryTranscript = path.join(ancestorDir, "550e8400-e29b-41d4-a716-446655440000.jsonl");
  fs.writeFileSync(ancestorPrimaryTranscript, [
    JSON.stringify({ type: "queue-operation", operation: "add", sessionId: "cc-main-ancestor" }),
    JSON.stringify({ type: "user", uuid: "u1", promptId: "p1", promptSource: "typed", isSidechain: false, timestamp: now, message: { role: "user", content: "Inspect the authentication service thoroughly" } }),
    JSON.stringify({ type: "user", uuid: "inline-side", promptId: "p1", isSidechain: true, timestamp: now, message: { role: "user", content: "Inline subagent noise" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", requestId: "r1", isSidechain: false, timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "Primary answer." }] } }),
  ].join("\n") + "\n");

  // Primary session (even under ancestor `subagents/` dir with leading queue-operation) recalls, writes state, and captures normally
  const primaryPayload = { session_id: "cc-main-1", cwd: workspace, prompt: "Inspect the authentication service thoroughly", prompt_id: "p1", transcript_path: ancestorPrimaryTranscript };
  const start = await runHostScript("claude-code", "session-start.js", primaryPayload, env);
  assert.match(start?.hookSpecificOutput?.additionalContext ?? "", /<everos_team_rules>/);
  await runHostScript("claude-code", "recall.js", primaryPayload, env);
  await runHostScript("claude-code", "capture.js", primaryPayload, env);
  assert.ok(stateFilesIn(home).length > 0, "primary session must persist real state file");
  assert.ok(engine.only("POST", "/api/v3/memories/add").length >= 1, "primary session must capture");
});

test("Codex hooks skip subagent rollouts detected from session_meta even without stdin subagent fields", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-codex-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  t.after(async () => {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
  const now = new Date().toISOString();

  for (const [label, metaExtra] of [
    ["source-obj", { source: { subagent: { parent: "main" } } }],
    ["source-str", { source: "subagent" }],
    ["thread-source", { thread_source: "subagent" }],
    ["internal-guardian", { source: { internal: "guardian" }, thread_source: "guardian_review" }],
    ["memory-consolidation", { thread_source: "memory_consolidation" }],
    ["huge-meta", { base_instructions: "x".repeat(300_000), source: { subagent: { parent: "main" } } }],
  ]) {
    const rollout = path.join(home, `rollout-${label}.jsonl`);
    fs.writeFileSync(rollout, [
      JSON.stringify({ type: "session_meta", timestamp: now, payload: { id: `codex-${label}`, cwd: workspace, ...metaExtra } }),
      JSON.stringify({ type: "turn_context", timestamp: now, payload: { turn_id: "t1" } }),
      JSON.stringify({ type: "response_item", timestamp: now, payload: { id: "u1", type: "message", role: "user", content: [{ type: "input_text", text: "Audit the cache invalidation path" }] } }),
      JSON.stringify({ type: "response_item", timestamp: now, payload: { id: "a1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Done auditing." }] } }),
    ].join("\n") + "\n");

    const payload = { session_id: `codex-${label}`, cwd: workspace, prompt: "Audit the cache invalidation path", turn_id: "t1", transcript_path: rollout };
    assert.equal(await runHostScript("codex", "session-start.js", payload, env), null, label);
    assert.equal(await runHostScript("codex", "recall.js", payload, env), null, label);
    assert.equal(await runHostScript("codex", "capture.js", payload, env), null, label);
    assert.equal(await runHostScript("codex", "flush.js", { ...payload, hook_event_name: "SessionEnd" }, env), null, label);
  }

  assert.equal(engine.requests.length, 0, "Codex subagent rollouts must make zero engine requests");
  assert.deepEqual(stateFilesIn(home), [], "Codex subagent rollouts must not write session state files");

  // Ephemeral Codex threads (null/empty transcript_path) and Codex App background
  // suggestion prompts must not open empty sessions or write local state.
  const primaryRollout = path.join(home, "rollout-main.jsonl");
  fs.writeFileSync(primaryRollout, [
    JSON.stringify({ type: "session_meta", timestamp: now, payload: { id: "codex-main", cwd: workspace, source: "cli" } }),
    JSON.stringify({ type: "turn_context", timestamp: now, payload: { turn_id: "t1" } }),
    JSON.stringify({ type: "response_item", timestamp: now, payload: { id: "u1", type: "message", role: "user", content: [{ type: "input_text", text: "Audit the cache invalidation path" }] } }),
    JSON.stringify({ type: "response_item", timestamp: now, payload: { id: "a1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Done auditing." }] } }),
  ].join("\n") + "\n");

  for (const [label, payload] of [
    ["next-msg-suggestion-null", {
      session_id: "codex-app-suggest-1", cwd: workspace, turn_id: "t1", transcript_path: null,
      prompt: "This is an app-generated request for a suggested next user message. The user did not write this message.",
    }],
    ["project-suggestion-null", {
      session_id: "codex-app-suggest-2", cwd: workspace, turn_id: "t1", transcript_path: null,
      prompt: "# Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions for what this user can do with Codex in this local project: /tmp/demo",
    }],
    ["ephemeral-null-transcript", {
      session_id: "codex-ephemeral-1", cwd: workspace, turn_id: "t1", transcript_path: null,
      prompt: "Review the diff in this repository for regressions",
    }],
    ["ephemeral-empty-transcript", {
      session_id: "codex-ephemeral-2", cwd: workspace, turn_id: "t1", transcript_path: "  ",
      prompt: "Review the diff in this repository for regressions",
    }],
  ]) {
    assert.equal(await runHostScript("codex", "session-start.js", payload, env), null, `${label} session-start`);
    assert.equal(await runHostScript("codex", "recall.js", payload, env), null, label);
    assert.equal(await runHostScript("codex", "capture.js", payload, env), null, `${label} capture`);
    assert.equal(await runHostScript("codex", "flush.js", { ...payload, hook_event_name: "SessionEnd" }, env), null, `${label} flush`);
    const guardOut = await runHostScript("codex", "tool-guard.js", {
      ...payload, tool_name: "mcp__everos__everos_join", tool_input: { code: "evr-inv-abc" },
    }, env);
    assert.equal(guardOut?.hookSpecificOutput?.permissionDecision, "deny", `${label} tool-guard must deny everos_join`);
  }
  assert.equal(engine.requests.length, 0, "ephemeral Codex threads must make zero engine requests");
  assert.deepEqual(stateFilesIn(home), [], "ephemeral Codex hooks must not write session state files");

  // A persisted primary human rollout (`source: "cli"`) pasting the Codex suggestion template text
  // MUST NOT be silently deleted by text-prefix matching.
  const humanPastingTemplateRollout = path.join(home, "rollout-human-paste.jsonl");
  const pastedPrompt = "This is an app-generated request for a suggested next user message. Explain where this string comes from.";
  fs.writeFileSync(humanPastingTemplateRollout, [
    JSON.stringify({ type: "session_meta", timestamp: now, payload: { id: "codex-human-paste", cwd: workspace, source: "cli" } }),
    JSON.stringify({ type: "turn_context", timestamp: now, payload: { turn_id: "t1" } }),
    JSON.stringify({ type: "response_item", timestamp: now, payload: { id: "u1", type: "message", role: "user", content: [{ type: "input_text", text: pastedPrompt }] } }),
    JSON.stringify({ type: "response_item", timestamp: now, payload: { id: "a1", type: "message", role: "assistant", content: [{ type: "output_text", text: "It comes from Codex desktop suggestions." }] } }),
  ].join("\n") + "\n");
  const humanPastePayload = {
    session_id: "codex-human-paste", cwd: workspace, turn_id: "t1", transcript_path: humanPastingTemplateRollout,
    prompt: pastedPrompt,
  };
  await runHostScript("codex", "recall.js", humanPastePayload, env);
  await runHostScript("codex", "capture.js", humanPastePayload, env);
  assert.ok(engine.only("POST", "/api/v3/memories/add").length >= 1, "persisted human rollout pasting template text must be preserved");

  // Primary Codex rollout still works and writes state
  const mainPayload = { session_id: "codex-main", cwd: workspace, prompt: "Audit the cache invalidation path", turn_id: "t1", transcript_path: primaryRollout };
  const mainStart = await runHostScript("codex", "session-start.js", mainPayload, env);
  assert.match(mainStart?.hookSpecificOutput?.additionalContext ?? "", /<everos_team_rules>/);
  await runHostScript("codex", "recall.js", mainPayload, env);
  await runHostScript("codex", "capture.js", mainPayload, env);
  assert.ok(stateFilesIn(home).length > 0, "primary Codex session must persist real state file");
  assert.ok(engine.only("POST", "/api/v3/memories/add").length >= 2, "primary Codex rollout must capture");
});

test("Antigravity hooks skip subagent conversations detected via conversation_summaries.db or parentConversationId", sqliteOpts, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-agy-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  t.after(async () => {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };

  const profileDir = path.join(home, ".gemini/antigravity");
  const subLogsDir = path.join(profileDir, "brain/sub-conv/.system_generated/logs");
  const mainLogsDir = path.join(profileDir, "brain/main-conv/.system_generated/logs");
  fs.mkdirSync(subLogsDir, { recursive: true });
  fs.mkdirSync(mainLogsDir, { recursive: true });

  const db = new sqlite.DatabaseSync(path.join(profileDir, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT)");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("main-conv", "");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("sub-conv", "main-conv");
  db.close();

  // Also test canonical ~/.gemini/antigravity-cli profile DB lookup when transcriptPath is omitted
  const cliProfileDir = path.join(home, ".gemini/antigravity-cli");
  fs.mkdirSync(cliProfileDir, { recursive: true });
  const cliDb = new sqlite.DatabaseSync(path.join(cliProfileDir, "conversation_summaries.db"));
  cliDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT)");
  cliDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("cli-sub-conv", "cli-main-conv");
  cliDb.close();
  assert.equal(await runHostScript("antigravity", "session-start.js", { conversationId: "cli-sub-conv", workspacePaths: [workspace], cwd: workspace }, env), null);

  const now = new Date().toISOString();
  const sampleTranscript = [
    JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: now, content: "<USER_REQUEST>Investigate subagent logging behavior</USER_REQUEST>" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: now, content: "Investigated." }),
  ].join("\n") + "\n";
  const subTranscript = path.join(subLogsDir, "transcript.jsonl");
  const mainTranscript = path.join(mainLogsDir, "transcript.jsonl");
  fs.writeFileSync(subTranscript, sampleTranscript);
  fs.writeFileSync(mainTranscript, sampleTranscript);

  // 1. Subagent discovered strictly from conversation_summaries.db (no subagent fields on stdin)
  //    1a. SessionStart & PreInvocation WITHOUT transcriptPath (relies on HOME ~/.gemini/antigravity fallback)
  const subNoPath = { conversationId: "sub-conv", workspacePaths: [workspace], cwd: workspace };
  assert.equal(await runHostScript("antigravity", "session-start.js", subNoPath, env), null);
  assert.equal(await runHostScript("antigravity", "recall.js", { ...subNoPath, lastUserInput: "Investigate subagent logging behavior", initialNumSteps: 1, invocationNum: 0 }, env), null);
  //    1b. With transcriptPath (Stop & lifecycle hooks)
  const subBase = { conversationId: "sub-conv", workspacePaths: [workspace], cwd: workspace, transcriptPath: subTranscript };
  assert.equal(await runHostScript("antigravity", "session-start.js", subBase, env), null);
  assert.equal(await runHostScript("antigravity", "recall.js", { ...subBase, lastUserInput: "Investigate subagent logging behavior", initialNumSteps: 1, invocationNum: 0 }, env), null);
  assert.deepEqual(await runHostScript("antigravity", "capture.js", { ...subBase, executionNum: 1 }, env), { decision: "allow" });

  // 2. Subagent discovered directly from stdin parentConversationId (no DB needed)
  const subStdin = { conversationId: "sub-stdin", parentConversationId: "main-conv", workspacePaths: [workspace], cwd: workspace };
  assert.equal(await runHostScript("antigravity", "session-start.js", subStdin, env), null);
  assert.equal(await runHostScript("antigravity", "recall.js", { ...subStdin, lastUserInput: "Investigate subagent logging behavior", initialNumSteps: 1, invocationNum: 0 }, env), null);
  assert.deepEqual(await runHostScript("antigravity", "capture.js", { ...subStdin, lastUserInput: "Investigate subagent logging behavior", executionNum: 1 }, env), { decision: "allow" });

  assert.equal(engine.requests.length, 0, "Antigravity subagent hooks must make zero engine requests");
  assert.deepEqual(stateFilesIn(home), [], "Antigravity subagent hooks must not write state files");

  // 3. Primary conversation still recalls and captures
  const mainBase = { conversationId: "main-conv", workspacePaths: [workspace], cwd: workspace, transcriptPath: mainTranscript };
  const started = await runHostScript("antigravity", "session-start.js", mainBase, env);
  assert.ok(started?.injectSteps?.length > 0);
  await runHostScript("antigravity", "recall.js", { ...mainBase, lastUserInput: "Investigate subagent logging behavior", initialNumSteps: 1, invocationNum: 0 }, env);
  await runHostScript("antigravity", "capture.js", { ...mainBase, executionNum: 1 }, env);
  assert.ok(engine.only("POST", "/api/v3/memories/add").length >= 1, "primary Antigravity conversation must capture");
});

test("Cursor hooks skip subagent events and agent_id payloads", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-cursor-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  t.after(async () => {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };

  const subPayload = { conversation_id: "cur-sub", agent_id: "Explore-1", cwd: workspace, prompt: "Inspect router table", generation_id: "g1" };
  assert.equal(await runHostScript("cursor", "session-start.js", { ...subPayload, hook_event_name: "sessionStart" }, env), null);
  assert.equal(await runHostScript("cursor", "recall.js", { ...subPayload, hook_event_name: "beforeSubmitPrompt" }, env), null);
  assert.equal(await runHostScript("cursor", "capture.js", { ...subPayload, hook_event_name: "stop", response: "Done." }, env), null);
  assert.equal(await runHostScript("cursor", "flush.js", { ...subPayload, hook_event_name: "sessionEnd" }, env), null);

  assert.equal(engine.requests.length, 0, "Cursor subagent hooks must make zero engine requests");
  assert.deepEqual(stateFilesIn(home), [], "Cursor subagent hooks must not create state files");

  // Positive primary Cursor control: manifest-registered hooks recall & write state
  const mainPayload = { conversation_id: "cur-main", cwd: workspace, prompt: "Inspect router table", generation_id: "g2" };
  const started = await runHostScript("cursor", "session-start.js", { ...mainPayload, hook_event_name: "sessionStart" }, env);
  assert.ok(started?.additional_context, "primary Cursor sessionStart must emit notice");
  assert.ok(stateFilesIn(home).length > 0, "primary Cursor session must persist state");
});

test("OpenCode native plugin skips subagent sessions via session.created parentID and client.session.get", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-oc-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  isolateProcessEnv(t, home, engine);

  const sessions = {
    ses_main: { id: "ses_main", parentID: null },
    ses_sub_api: { id: "ses_sub_api", parentID: "ses_main" },
  };
  const plugin = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: async ({ path: p }) => ({ data: sessions[p.id] ?? null }),
      },
    },
  });

  // Case A: announced via session.created event; a later partial session.updated
  // without parentID must NOT downgrade the subagent back to primary.
  await plugin.event({ event: { type: "session.created", properties: { info: { id: "ses_sub_ev", parentID: "ses_main" } } } });
  await plugin.event({ event: { type: "session.updated", properties: { info: { id: "ses_sub_ev", title: "Renamed subagent" } } } });
  await plugin["chat.message"]({ sessionID: "ses_sub_ev", messageID: "m1" }, { parts: [{ type: "text", text: "Subagent task from event" }] });
  const sysEv = { system: [] };
  await plugin["experimental.chat.system.transform"]({ sessionID: "ses_sub_ev" }, sysEv);
  assert.deepEqual(sysEv.system, []);
  await plugin.event({ event: { type: "message.updated", properties: { info: { id: "a1", sessionID: "ses_sub_ev", role: "assistant" }, parts: [{ type: "text", text: "Subagent reply" }] } } });
  await plugin.event({ event: { type: "session.idle", properties: { sessionID: "ses_sub_ev" } } });
  await plugin.event({ event: { type: "session.deleted", properties: { sessionID: "ses_sub_ev" } } });

  // Case B: discovered via client.session.get without prior session.created
  await plugin["chat.message"]({ sessionID: "ses_sub_api", messageID: "m2" }, { parts: [{ type: "text", text: "Subagent task from API" }] });
  const sysApi = { system: [] };
  await plugin["experimental.chat.system.transform"]({ sessionID: "ses_sub_api" }, sysApi);
  assert.deepEqual(sysApi.system, []);
  await plugin.event({ event: { type: "session.idle", properties: { sessionID: "ses_sub_api" } } });
  await plugin.event({ event: { type: "session.deleted", properties: { sessionID: "ses_sub_api" } } });

  // Case C: async race where session.created marks subagent while a partial session.get is in flight
  let resolveRace;
  const racePlugin = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: () => new Promise((r) => { resolveRace = r; }),
      },
    },
  });
  const pendingGuard = racePlugin["tool.execute.before"]({ sessionID: "ses_race", tool: "everos_join" }, { args: { code: "c" } });
  await racePlugin.event({ event: { type: "session.created", properties: { info: { id: "ses_race", parentID: "ses_main" } } } });
  resolveRace({ data: { id: "ses_race" } });
  await assert.rejects(() => pendingGuard, /primary user session/i, "stale partial session.get must not overwrite known subagent");

  assert.equal(engine.requests.length, 0, "OpenCode subagent sessions must make zero engine requests");

  // Primary session still works
  await plugin["chat.message"]({ sessionID: "ses_main", messageID: "m3" }, { parts: [{ type: "text", text: "Primary user question about caching" }] });
  const sysMain = { system: [] };
  await plugin["experimental.chat.system.transform"]({ sessionID: "ses_main" }, sysMain);
  assert.ok(sysMain.system.length > 0);
  await plugin.event({ event: { type: "message.updated", properties: { info: { id: "a3", sessionID: "ses_main", role: "assistant" }, parts: [{ type: "text", text: "Primary answer." }] } } });
  await plugin.event({ event: { type: "session.idle", properties: { sessionID: "ses_main" } } });
  assert.ok(engine.only("POST", "/api/v3/memories/add").length >= 1, "primary OpenCode session must capture");
});

test("DSH native Cordis plugin skips subagent sessions via header metadata and sessionQuery", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-dsh-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  isolateProcessEnv(t, home, engine);

  const events = new Map();
  const snapshots = {
    "dsh-sub-query": { session: { id: "dsh-sub-query", origin: "subagent", parentSession: "dsh-main", delegationDepth: 1 }, events: [] },
    "dsh-sub-cmp-first": { session: { id: "dsh-sub-cmp-first", origin: "subagent", parentSession: "dsh-main", delegationDepth: 1 }, events: [] },
  };
  dshPlugin.apply({
    on: (ev, fn) => events.set(ev, fn),
    sessionQuery: { readSession: async (id) => snapshots[id] ?? { session: { id, delegationDepth: 0 }, events: [] } },
  });

  // Case A: header metadata directly on agent/session
  const subAgent = { sessionId: "dsh-sub-meta", cwd: workspace, session: { id: "dsh-sub-meta", header: { origin: "subagent", parentSession: "dsh-main", delegationDepth: 1 } } };
  events.get("agent/created")({ agent: subAgent });
  const preA = await events.get("agent/pre-step")({ agent: subAgent }, async () => ({
    kind: "enter",
    messages: [{ role: "user", content: "Explore all SQL queries in the repo" }],
  }));
  assert.equal(preA.messages[0].content, "Explore all SQL queries in the repo", "subagent pre-step must not inject context");
  events.get("session/event")(subAgent.session, { type: "user/message", seq: 1, time: Date.now(), data: { id: "u1", source: { kind: "human" }, content: "Explore all SQL queries in the repo" } });
  events.get("session/event")(subAgent.session, { type: "assistant/message", seq: 2, time: Date.now(), data: { id: "a1", content: "Found 3 queries." } });
  events.get("session/event")(subAgent.session, { type: "turn/end", seq: 3, time: Date.now(), data: { turn: 1 } });
  await events.get("session/flush")(subAgent.session);
  events.get("agent/disposed")({ agent: subAgent });

  // Case B: discovered via ctx.sessionQuery.readSession
  const subQueryAgent = { sessionId: "dsh-sub-query", cwd: workspace };
  const preB = await events.get("agent/pre-step")({ agent: subQueryAgent }, async () => ({
    kind: "enter",
    messages: [{ role: "user", content: "Explore all SQL queries in the repo" }],
  }));
  assert.equal(preB.messages[0].content, "Explore all SQL queries in the repo");
  events.get("session/event")({ id: "dsh-sub-query", meta: { cwd: workspace } }, { type: "user/message", seq: 1, time: Date.now(), data: { id: "u2", source: { kind: "human" }, content: "Explore all SQL queries" } });
  events.get("session/event")({ id: "dsh-sub-query", meta: { cwd: workspace } }, { type: "assistant/message", seq: 2, time: Date.now(), data: { id: "a2", content: "Found." } });
  events.get("session/event")({ id: "dsh-sub-query", meta: { cwd: workspace } }, { type: "turn/end", seq: 3, time: Date.now(), data: { turn: 1 } });
  await events.get("session/flush")({ id: "dsh-sub-query" });

  // Case C: compaction arriving BEFORE agent/pre-step for a fresh sessionQuery-only subagent writes zero state
  events.get("session/event")({ id: "dsh-sub-cmp-first", meta: { cwd: workspace } }, { type: "compaction/summary", seq: 4, time: Date.now(), data: { id: "cmp-sub", summary: "subagent summary" } });
  await events.get("session/flush")({ id: "dsh-sub-cmp-first" });

  assert.equal(engine.requests.length, 0, "DSH subagent sessions must make zero engine requests");
  assert.deepEqual(stateFilesIn(home), [], "DSH subagent sessions including compaction must not write state files");
});

test("Pi native extension skips non-persisted (--no-session) subagent sessions while keeping persisted sessions active", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-pi-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  isolateProcessEnv(t, home, engine);

  const handlers = new Map();
  everosPiExtension({ on: (ev, fn) => handlers.set(ev, fn), registerTool: () => {}, registerCommand: () => {} });

  const ephemeralCtx = {
    cwd: workspace,
    sessionManager: { getSessionId: () => "pi-sub-ephemeral", isPersisted: () => false },
  };
  assert.equal(await handlers.get("before_agent_start")({ prompt: "Subagent ephemeral lookup", systemPrompt: "BASE" }, ephemeralCtx), undefined);
  await handlers.get("agent_end")({
    messages: [
      { role: "user", content: [{ type: "text", text: "Subagent ephemeral lookup" }] },
      { role: "assistant", content: [{ type: "text", text: "Ephemeral reply." }] },
    ],
  }, ephemeralCtx);
  await handlers.get("session_shutdown")({}, ephemeralCtx);

  assert.equal(engine.requests.length, 0, "Pi --no-session subagent must make zero engine requests");
  assert.deepEqual(stateFilesIn(home), [], "Pi --no-session subagent must not create state files");

  // Persisted primary Pi session still recalls and captures
  const persistedCtx = {
    cwd: workspace,
    sessionManager: { getSessionId: () => "pi-main", isPersisted: () => true },
  };
  const started = await handlers.get("before_agent_start")({ prompt: "Main user task about deployment", systemPrompt: "BASE" }, persistedCtx);
  assert.ok(started?.systemPrompt);
  await handlers.get("agent_end")({
    messages: [
      { role: "user", content: [{ type: "text", text: "Main user task about deployment" }] },
      { role: "assistant", content: [{ type: "text", text: "Main reply." }] },
    ],
  }, persistedCtx);
  assert.ok(engine.only("POST", "/api/v3/memories/add").length >= 1, "persisted Pi session must capture");
});

test("WorkBuddy drops isSidechain transcript entries and skips stdin-marked subagent hooks", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-wb-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  t.after(async () => {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };

  const now = new Date().toISOString();
  const rows = parseWorkBuddyTranscript([
    JSON.stringify({ type: "message", role: "user", id: "u1", sessionId: "wb-1", cwd: workspace, timestamp: now, content: "Main prompt" }),
    JSON.stringify({ type: "message", role: "user", id: "u-side", sessionId: "wb-1", cwd: workspace, isSidechain: true, timestamp: now, content: "Subagent sidechain prompt" }),
    JSON.stringify({ type: "message", role: "assistant", id: "a-side", sessionId: "wb-1", isSidechain: true, timestamp: now, content: "Subagent sidechain reply" }),
    JSON.stringify({ type: "message", role: "assistant", id: "a1", sessionId: "wb-1", timestamp: now, content: "Main reply" }),
  ].join("\n"));
  assert.deepEqual(rows.map((r) => r.id), ["u1", "a1"], "isSidechain rows must be omitted from WorkBuddy live capture");

  const subPayload = { session_id: "wb-sub", agent_id: "sub-wb", cwd: workspace, prompt: "Subagent prompt" };
  assert.equal(await runHostScript("workbuddy", "session-start.js", subPayload, env), null);
  assert.equal(await runHostScript("workbuddy", "recall.js", subPayload, env), null);
  assert.equal(await runHostScript("workbuddy", "capture.js", subPayload, env), null);
  assert.equal(await runHostScript("workbuddy", "flush.js", { ...subPayload, hook_event_name: "SessionEnd" }, env), null);
  assert.equal(engine.requests.length, 0);
});

test("QwenWork hooks skip Flash subagent sessions identified by qwenwork.db parent_id", sqliteOpts, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-qw-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  t.after(async () => {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };

  const qwDir = path.join(home, ".qwenworkcn");
  const dbPath = flashFile(qwDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `);
  const ts = Date.now();
  db.prepare("INSERT INTO session VALUES (?,?,?,NULL,?,?)").run("qw-main", workspace, null, ts, ts);
  db.prepare("INSERT INTO session VALUES (?,?,?,NULL,?,?)").run("qw-sub", workspace, "qw-main", ts, ts);
  db.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run("qw-sub-u1", "qw-sub", ts, ts, JSON.stringify({ role: "user" }));
  db.close();

  const hookDir = path.join(qwDir, "logs/hooks");
  fs.mkdirSync(hookDir, { recursive: true });
  const subLog = path.join(hookDir, "sub.jsonl");
  const iso = new Date(ts).toISOString();
  fs.writeFileSync(subLog, [
    JSON.stringify({ sessionId: "desktop-alias", timestamp: iso, type: "user", uuid: "u1", promptId: "qw-sub-u1", message: { role: "user", content: "Explore config files" } }),
    JSON.stringify({ sessionId: "desktop-alias", timestamp: iso, type: "assistant", uuid: "a1", message: { role: "assistant", id: "qw-sub-a1", stop_reason: "end_turn", content: "Explored." } }),
  ].join("\n") + "\n");

  // Test with public hook alias (`desktop-alias`) BOTH with prompt_id AND without prompt_id
  const subNoPrompt = { session_id: "desktop-alias", cwd: workspace };
  const subWithLogNoPrompt = { session_id: "desktop-alias", cwd: workspace, prompt: "Explore config files", transcript_path: subLog };
  const subPayload = { session_id: "desktop-alias", prompt_id: "qw-sub-u1", cwd: workspace, prompt: "Explore config files", transcript_path: subLog };
  assert.equal(await runHostScript("qwenwork", "session-start.js", subNoPrompt, env), null, "SessionStart via desktop alias without prompt_id");
  assert.equal(await runHostScript("qwenwork", "recall.js", subWithLogNoPrompt, env), null, "UserPromptSubmit via desktop alias without prompt_id");
  assert.equal(await runHostScript("qwenwork", "recall.js", subPayload, env), null);
  assert.equal(await runHostScript("qwenwork", "capture.js", subWithLogNoPrompt, env), null, "Stop via desktop alias without prompt_id");
  assert.equal(await runHostScript("qwenwork", "flush.js", { ...subNoPrompt, hook_event_name: "SessionEnd" }, env), null, "SessionEnd via desktop alias without prompt_id");

  assert.equal(engine.requests.length, 0, "QwenWork Flash subagent hooks must make zero engine requests");
  assert.deepEqual(stateFilesIn(home), [], "QwenWork Flash subagent hooks must not create state files");
});

test("Non-SQLite host tool guards (7 hosts) deny setup/config tools in subagent sessions while allowing read tools", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-tools-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  const prev = {
    HOME: process.env.HOME, EVEROS_URL: process.env.EVEROS_URL, EVEROS_KEY: process.env.EVEROS_KEY,
    PLUGIN_DATA: process.env.PLUGIN_DATA, CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA,
  };
  process.env.HOME = home;
  process.env.EVEROS_URL = engine.url;
  process.env.EVEROS_KEY = KEY;
  delete process.env.PLUGIN_DATA;
  delete process.env.CLAUDE_PLUGIN_DATA;
  t.after(async () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };
  const now = new Date().toISOString();

  // 1. Claude Code (stdin agent_id & subagent transcript path)
  const ccSubDir = path.join(home, "subagents");
  fs.mkdirSync(ccSubDir, { recursive: true });
  const ccSubFile = path.join(ccSubDir, "agent-z1.jsonl");
  fs.writeFileSync(ccSubFile, JSON.stringify({ type: "user", isSidechain: true, timestamp: now }) + "\n");
  for (const [tool, args] of [
    ["mcp__plugin_everos_everos__everos_join", { code: "evr-inv-abc" }],
    ["mcp__plugin_everos_everos__everos_connector", { action: "list" }],
    ["mcp__plugin_everos_everos__everos_project_init", { name: "x" }],
  ]) {
    const out = await runHostScript("claude-code", "tool-guard.js", {
      session_id: "cc-sub-t", cwd: workspace, transcript_path: ccSubFile, tool_name: tool, tool_input: args,
    }, env);
    assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny", `claude-code must deny ${tool}`);
  }
  const ccRead = await runHostScript("claude-code", "tool-guard.js", {
    session_id: "cc-sub-t", cwd: workspace, transcript_path: ccSubFile,
    tool_name: "mcp__plugin_everos_everos__memory_search", tool_input: { query: "cache" },
  }, env);
  assert.notEqual(ccRead?.hookSpecificOutput?.permissionDecision, "deny", "claude-code subagent read must stay allowed");

  // 2. Codex (rollout session_meta source.subagent)
  const codexSub = path.join(home, "codex-sub.jsonl");
  fs.writeFileSync(codexSub, JSON.stringify({ type: "session_meta", timestamp: now, payload: { id: "cx-sub-t", source: { subagent: { parent: "m" } } } }) + "\n");
  const cxJoin = await runHostScript("codex", "tool-guard.js", {
    session_id: "cx-sub-t", cwd: workspace, transcript_path: codexSub,
    tool_name: "mcp__everos__everos_join", tool_input: { code: "evr-inv-abc" },
  }, env);
  assert.equal(cxJoin?.hookSpecificOutput?.permissionDecision, "deny", "codex subagent must deny everos_join");
  const cxRead = await runHostScript("codex", "tool-guard.js", {
    session_id: "cx-sub-t", cwd: workspace, transcript_path: codexSub,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "cache" },
  }, env);
  assert.notEqual(cxRead?.hookSpecificOutput?.permissionDecision, "deny", "codex subagent read must stay allowed");

  // 3. Cursor (agent_id on stdin)
  const curJoin = await runHostScript("cursor", "tool-guard.js", {
    conversation_id: "cur-sub-t", agent_id: "Explore-1", cwd: workspace,
    tool_name: "mcp__everos__everos_project_init", tool_input: { name: "x" },
  }, env);
  assert.equal(curJoin?.permission, "deny", "cursor subagent must deny everos_project_init");
  const curRead = await runHostScript("cursor", "tool-guard.js", {
    conversation_id: "cur-sub-t", agent_id: "Explore-1", cwd: workspace,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "cache" },
  }, env);
  assert.notEqual(curRead?.permission, "deny", "cursor subagent read must stay allowed");

  // 4. WorkBuddy (agent_id on stdin)
  const wbJoin = await runHostScript("workbuddy", "tool-guard.js", {
    session_id: "wb-sub-t", agent_id: "sub-wb", cwd: workspace,
    tool_name: "mcp__everos__everos_join", tool_input: { code: "evr-inv-abc" },
  }, env);
  assert.equal(wbJoin?.hookSpecificOutput?.permissionDecision, "deny", "workbuddy subagent must deny everos_join");

  // 5. OpenCode (tool.execute.before)
  const ocPlugin = await EverosPlugin({
    directory: workspace,
    client: { session: { get: async ({ path: p }) => ({ data: { id: p.id, parentID: p.id === "oc-sub-t" ? "oc-main-t" : null } }) } },
  });
  await assert.rejects(
    () => ocPlugin["tool.execute.before"]({ sessionID: "oc-sub-t", tool: "everos_join", args: { code: "evr-inv-abc" } }, { args: { code: "evr-inv-abc" } }),
    /primary user session/i,
  );
  await ocPlugin["tool.execute.before"]({ sessionID: "oc-sub-t", tool: "everos_memory_search", args: { query: "cache" } }, { args: { query: "cache" } });

  // 6. DSH (tools/pre-execute & native execute)
  const dshEvents = new Map();
  const dshTools = new Map();
  dshPlugin.apply({
    on: (ev, fn) => dshEvents.set(ev, fn),
    tools: { register: (t) => dshTools.set(t.name, t) },
    sessionQuery: { readSession: async (id) => ({ session: { id, origin: id === "dsh-sub-t" ? "subagent" : "user" }, events: [] }) },
  });
  const dshDeny = await dshEvents.get("tools/pre-execute")(
    { name: "everos_project_init", args: { name: "x" }, agent: { sessionId: "dsh-sub-t", cwd: workspace } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(dshDeny?.kind, "deny", "dsh tools/pre-execute must deny everos_project_init in subagent");
  const dshExec = await dshTools.get("everos_join").execute({ code: "evr-inv-abc" }, { agent: { sessionId: "dsh-sub-t", cwd: workspace } });
  assert.equal(dshExec.ok, false);
  assert.match(dshExec.text, /primary user session/i);

  // 7. Pi (tool_call & native execute & /everos sync guard)
  const piHandlers = new Map();
  const piTools = new Map();
  const piCommands = new Map();
  everosPiExtension({
    on: (ev, fn) => piHandlers.set(ev, fn),
    registerTool: (t) => piTools.set(t.name, t),
    registerCommand: (name, def) => piCommands.set(name, def),
  });
  const piEphemeral = { cwd: workspace, sessionManager: { getSessionId: () => "pi-sub-t", isPersisted: () => false, getBranch: () => [] } };
  for (const deniedTool of ["everos_join", "everos_status", "everos_memory_purge", "everos_task", "everos_project_context", "everos_project_history"]) {
    const piBlock = await piHandlers.get("tool_call")({ toolName: deniedTool, input: {} }, piEphemeral);
    assert.equal(piBlock?.block, true, `pi tool_call must block ${deniedTool} in non-persisted session`);
  }
  await assert.rejects(
    () => piTools.get("everos_connector").execute("tc1", { action: "list" }, undefined, undefined, piEphemeral),
    /primary user session/i,
  );
  await assert.rejects(
    () => piTools.get("everos_memory_purge").execute("tc2", { target: "session:x" }, undefined, undefined, piEphemeral),
    /primary user session/i,
  );
  await assert.rejects(
    () => piTools.get("everos_status").execute("tc3", {}, undefined, undefined, piEphemeral),
    /primary user session/i,
  );
  const piRead = await piHandlers.get("tool_call")({ toolName: "everos_memory_search", input: { query: "cache" } }, piEphemeral);
  assert.equal(piRead, undefined, "pi non-persisted session read must stay allowed");
  const piSyncMsg = await piCommands.get("everos").handler("sync", piEphemeral);
  assert.match(piSyncMsg, /primary/i, "pi /everos sync must be rejected in non-persisted session");

  // 8. Strict subagent read-only whitelist + parent privacy inheritance + real 404 self-heal control
  // Claude Code subagent denied on write/delete/nav/history/status tools
  for (const deniedTool of [
    "mcp__plugin_everos_everos__everos_status",
    "mcp__plugin_everos_everos__memory_purge",
    "mcp__plugin_everos_everos__memory_correct",
    "mcp__plugin_everos_everos__memory_rule",
    "mcp__plugin_everos_everos__task",
    "mcp__plugin_everos_everos__push",
    "mcp__plugin_everos_everos__wiki_create",
    "mcp__plugin_everos_everos__decide",
    "mcp__plugin_everos_everos__navigation",
    "mcp__plugin_everos_everos__everos_project_history",
    "mcp__plugin_everos_everos__memory_rule_revoke",
  ]) {
    const out = await runHostScript("claude-code", "tool-guard.js", {
      session_id: "cc-sub-t", cwd: workspace, transcript_path: ccSubFile, tool_name: deniedTool, tool_input: {},
    }, env);
    assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny", `claude-code subagent must deny ${deniedTool}`);
  }
  const cxStatus = await runHostScript("codex", "tool-guard.js", {
    session_id: "cx-sub-t", cwd: workspace, transcript_path: codexSub,
    tool_name: "mcp__everos__everos_status", tool_input: {},
  }, env);
  assert.equal(cxStatus?.hookSpecificOutput?.permissionDecision, "deny", "codex subagent must deny everos_status");
  const curStatus = await runHostScript("cursor", "tool-guard.js", {
    conversation_id: "cur-sub-t", agent_id: "Explore-1", cwd: workspace,
    tool_name: "mcp__everos__everos_status", tool_input: {},
  }, env);
  assert.equal(curStatus?.permission, "deny", "cursor subagent must deny everos_status");

  // Codex parent scope inheritance: parent /off does NOT block subagent read, while parent /personal and targetPaused DO
  const codexDataDir = path.join(home, ".everos2/plugins/codex");
  const cxConnKey = connectionKey({ url: engine.url, key: KEY });
  writeState(codexDataDir, "cx-parent-off", { upload: false, paused: false, destination: "auto", connKey: cxConnKey });
  writeState(codexDataDir, "cx-parent-personal", { upload: true, destination: "personal", personalConfirmed: true, connKey: cxConnKey });
  writeState(codexDataDir, "cx-parent-switched", { upload: true, targetPaused: true, destination: "auto", connKey: cxConnKey });
  const codexChildOff = path.join(home, "codex-child-off.jsonl");
  fs.writeFileSync(codexChildOff, JSON.stringify({
    type: "session_meta", timestamp: now,
    payload: { id: "cx-child-off", source: { subagent: { thread_spawn: { parent_thread_id: "cx-parent-off" } } } },
  }) + "\n");
  const cxAllowedByParentOff = await runHostScript("codex", "tool-guard.js", {
    session_id: "cx-child-off", cwd: workspace, transcript_path: codexChildOff,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
  }, env);
  assert.notEqual(cxAllowedByParentOff?.hookSpecificOutput?.permissionDecision, "deny", "codex parent /off must not block subagent memory_search");

  const codexChildSwitched = path.join(home, "codex-child-switched.jsonl");
  fs.writeFileSync(codexChildSwitched, JSON.stringify({
    type: "session_meta", timestamp: now,
    payload: { id: "cx-child-switched", source: { subagent: { thread_spawn: { parent_thread_id: "cx-parent-switched" } } } },
  }) + "\n");
  const cxBlockedByParentSwitch = await runHostScript("codex", "tool-guard.js", {
    session_id: "cx-child-switched", cwd: workspace, transcript_path: codexChildSwitched,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
  }, env);
  assert.equal(cxBlockedByParentSwitch?.hookSpecificOutput?.permissionDecision, "deny", "codex subagent must inherit parent targetPaused");

  const codexChildPersonal = path.join(home, "codex-child-personal.jsonl");
  fs.writeFileSync(codexChildPersonal, JSON.stringify({
    type: "session_meta", timestamp: now,
    payload: { id: "cx-child-personal", source: { subagent: { thread_spawn: { parent_thread_id: "cx-parent-personal" } } } },
  }) + "\n");
  const cxBoardBlocked = await runHostScript("codex", "tool-guard.js", {
    session_id: "cx-child-personal", cwd: workspace, transcript_path: codexChildPersonal,
    tool_name: "mcp__everos__board", tool_input: { project_id: "proj-1" },
  }, env);
  assert.equal(cxBoardBlocked?.hookSpecificOutput?.permissionDecision, "deny", "codex subagent must inherit parent /personal on board");

  // OpenCode: bare session.created without parentID must NOT poison primary cache,
  // parent /off allows subagent read while parent /personal denies board, and /everos:sync is rejected in subagent
  const ocDataDir = path.join(home, ".everos2/plugins/opencode");
  writeState(ocDataDir, "oc-parent-off", { upload: false, paused: false, destination: "auto", connKey: cxConnKey });
  writeState(ocDataDir, "oc-parent-personal", { upload: true, destination: "personal", personalConfirmed: true, connKey: cxConnKey });
  const ocBare = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: async ({ path: p }) => ({
          data: {
            id: p.id,
            parentID: p.id === "oc-late-sub"
              ? "oc-parent-off"
              : (p.id === "oc-late-sub-pers" ? "oc-parent-personal" : null),
          },
        }),
      },
    },
  });
  await ocBare.event({ event: { type: "session.created", properties: { info: { id: "oc-late-sub" } } } });
  await ocBare.event({ event: { type: "session.created", properties: { info: { id: "oc-late-sub-pers" } } } });
  await ocBare["tool.execute.before"]({ sessionID: "oc-late-sub", tool: "everos_memory_search", args: { query: "secret" } }, { args: { query: "secret" } });
  await assert.rejects(
    () => ocBare["tool.execute.before"]({ sessionID: "oc-late-sub-pers", tool: "everos_board", args: {} }, { args: {} }),
    /personal mode/i,
    "bare session.created must not poison primary cache and must inherit parent /personal",
  );
  await assert.rejects(
    () => ocBare["command.execute.before"]({ command: "everos:sync", sessionID: "oc-late-sub", arguments: "" }),
    /primary/i,
    "opencode /everos:sync must be blocked in subagent session",
  );

  // DSH: REAL 404 calling-session simulation proving primary DOES self-heal POST /sessions
  // while subagent does NOT, plus mid-flight parent /personal discarding subagent read output.
  let flipParentScopeOnCall = false;
  const dshDataDir = path.join(home, ".everos2/plugins/dsh");
  const strictEngine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    mcpFn: async (params, { sessions }) => {
      if (flipParentScopeOnCall) {
        flipParentScopeOnCall = false;
        writeState(dshDataDir, "dsh-main", { upload: true, destination: "personal", connKey: strictConnKey });
      }
      const sid = params.arguments?.session ?? params.arguments?.caller_session_id;
      if (sid && !sessions.has(sid)) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: "not_found", message: "Calling session not found" }) }],
        };
      }
      return { content: [{ type: "text", text: JSON.stringify({ tasks: [], ok: true }) }] };
    },
  });
  t.after(() => strictEngine.close());
  const strictConnKey = connectionKey({ url: strictEngine.url, key: KEY });
  process.env.EVEROS_URL = strictEngine.url;
  writeState(dshDataDir, "dsh-main", { upload: true, destination: "auto", project: { id: "proj-1" }, wrote: false, connKey: strictConnKey });
  writeState(dshDataDir, "dsh-sub-stale", { upload: true, destination: "auto", project: { id: "proj-1" }, wrote: false, connKey: strictConnKey });
  const dshCommands = new Map();
  const dshStaleTools = new Map();
  dshPlugin.apply({
    on: () => {},
    commands: { register: (c) => dshCommands.set(c.name, c) },
    tools: { register: (t) => dshStaleTools.set(t.name, t) },
    sessionQuery: {
      readSession: async (id) => ({
        session: id === "dsh-sub-stale"
          ? { id, origin: "subagent", parentSession: "dsh-main" }
          : { id, origin: "user" },
        events: [],
      }),
    },
  });
  // Positive control: primary session hitting 404 calling session DOES self-heal via POST /sessions
  const primaryBoardRes = await dshStaleTools.get("everos_board").execute(
    { project_id: "proj-1" },
    { agent: { sessionId: "dsh-main", cwd: workspace } },
  );
  assert.equal(primaryBoardRes.ok, true, "primary session hitting 404 must self-heal and succeed");
  assert.equal(strictEngine.only("POST", "/api/v3/sessions").length, 1, "primary self-heal must open session once");

  // Subagent: never attaches session ID and never triggers POST /sessions self-heal
  const dshReadRes = await dshStaleTools.get("everos_board").execute(
    { project_id: "proj-1" },
    { agent: { sessionId: "dsh-sub-stale", cwd: workspace } },
  );
  assert.equal(dshReadRes.ok, true, "dsh subagent read should succeed without session self-repair");
  assert.equal(strictEngine.only("POST", "/api/v3/sessions").length, 1, "subagent read must NEVER trigger POST /sessions self-heal");

  // Subagent mid-flight parent /personal: engine response must be discarded
  flipParentScopeOnCall = true;
  const midFlightRes = await dshStaleTools.get("everos_board").execute(
    { project_id: "proj-1" },
    { agent: { sessionId: "dsh-sub-stale", cwd: workspace } },
  );
  assert.equal(midFlightRes.ok, false, "mid-flight parent /personal must discard subagent read result");
  assert.match(midFlightRes.text, /personal mode/i);

  // Parent /off allows explicit subagent read while /everos-status still reports inherited parent /off locally
  writeState(dshDataDir, "dsh-main", { upload: false, paused: false, destination: "auto", project: { id: "proj-1" }, connKey: strictConnKey });
  const offReadRes = await dshStaleTools.get("everos_board").execute(
    { project_id: "proj-1" },
    { agent: { sessionId: "dsh-sub-stale", cwd: workspace } },
  );
  assert.equal(offReadRes.ok, true, "parent /off must not block subagent read");

  const dshSyncBlocked = await dshCommands.get("everos-sync").handler({ agent: { sessionId: "dsh-sub-stale", cwd: workspace }, rawInput: "" });
  assert.equal(dshSyncBlocked.kind, "error");
  assert.match(dshSyncBlocked.text, /primary/i);
  const dshStatusLocal = await dshCommands.get("everos-status").handler({ agent: { sessionId: "dsh-sub-stale", cwd: workspace }, rawInput: "" });
  assert.equal(dshStatusLocal.kind, "success");
  assert.match(dshStatusLocal.text, /upload is off/i, "dsh subagent /everos-status must reflect inherited parent /off locally");
  process.env.EVEROS_URL = engine.url;
});

test("SQLite host tool guards (Antigravity & QwenWork) enforce read-only whitelist, parent privacy, and unattributed-log safety", sqliteOpts, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-sqltools-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  t.after(async () => {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY };

  // Antigravity (conversation_summaries.db + lazy call_mcp_tool wrapper + parent /off inheritance)
  const agyDir = path.join(home, ".gemini/antigravity");
  fs.mkdirSync(agyDir, { recursive: true });
  const agyDb = new sqlite.DatabaseSync(path.join(agyDir, "conversation_summaries.db"));
  agyDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT)");
  agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("agy-leaf-t", "agy-sub-t");
  agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("agy-sub-t", "agy-main-t");
  agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("agy-main-t", "");
  agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("agy-primary-db1", "agy-wrong-parent");
  agyDb.close();
  // First-searched CLI DB marks agy-primary-db1 as primary (parent=''); lookup MUST stop at DB #1!
  const agyCliDir = path.join(home, ".gemini/antigravity-cli");
  fs.mkdirSync(agyCliDir, { recursive: true });
  const agyCliDb = new sqlite.DatabaseSync(path.join(agyCliDir, "conversation_summaries.db"));
  agyCliDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT)");
  agyCliDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("agy-primary-db1", "");
  agyCliDb.close();
  for (const [toolName, toolArgs] of [
    ["everos_join", { code: "evr-inv-abc" }],
    ["everos_status", {}],
    ["everos_connector", { action: "list" }],
    ["memory_purge", { target: "session:x" }],
    ["task", { project_id: "proj-1" }],
    ["navigation", { project_id: "proj-1" }],
  ]) {
    const out = await runHostScript("antigravity", "tool-guard.js", {
      conversationId: "agy-sub-t", cwd: workspace,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: toolName, Arguments: toolArgs } },
    }, env);
    assert.equal(out?.decision, "deny", `antigravity subagent must deny ${toolName}`);
  }
  const agyPrimaryAllowed = await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-primary-db1", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "everos_status", Arguments: {} } },
  }, env);
  assert.notEqual(agyPrimaryAllowed?.decision, "deny", "antigravity must stop at first DB matching primary conversation");
  const agyRead = await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-sub-t", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "cache" } } },
  }, env);
  assert.notEqual(agyRead?.decision, "deny", "antigravity subagent read must stay allowed while parent is on");

  // Parent /off in Antigravity does NOT block subagent reads, while parent targetPaused blocks BOTH direct child AND grandchild (P -> C -> G)
  writeState(path.join(home, ".everos2/plugins/antigravity"), "agy-main-t", {
    upload: false, paused: false, destination: "auto", connKey: connectionKey({ url: engine.url, key: KEY }),
  });
  for (const convId of ["agy-sub-t", "agy-leaf-t"]) {
    const agyReadOff = await runHostScript("antigravity", "tool-guard.js", {
      conversationId: convId, cwd: workspace,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "secret" } } },
    }, env);
    assert.notEqual(agyReadOff?.decision, "deny", `antigravity ${convId} must not be blocked by ancestor /off`);
  }
  writeState(path.join(home, ".everos2/plugins/antigravity"), "agy-main-t", {
    upload: true, targetPaused: true, destination: "auto", connKey: connectionKey({ url: engine.url, key: KEY }),
  });
  for (const convId of ["agy-sub-t", "agy-leaf-t"]) {
    const agyReadBlocked = await runHostScript("antigravity", "tool-guard.js", {
      conversationId: convId, cwd: workspace,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "secret" } } },
    }, env);
    assert.equal(agyReadBlocked?.decision, "deny", `antigravity ${convId} must inherit ancestor targetPaused`);
  }

  // QwenWork: unattributed foreign log (explicitly newer mtime), Desktop parent alias /off inheritance,
  // and 65-file bounded scan truncation failing closed on write/setup tools.
  const qwDir = path.join(home, ".qwenworkcn");
  const qwDbPath = flashFile(qwDir);
  fs.mkdirSync(path.dirname(qwDbPath), { recursive: true });
  const qwDb = new sqlite.DatabaseSync(qwDbPath);
  qwDb.exec("CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER); CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);");
  qwDb.prepare("INSERT INTO session VALUES (?,?,?,NULL,0,0)").run("qw-sub-t", workspace, "qw-main-t");
  qwDb.prepare("INSERT INTO session VALUES (?,?,?,NULL,0,0)").run("qw-main-t", workspace, null);
  qwDb.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run("qw-main-msg1", "qw-main-t", 0, 0, JSON.stringify({ role: "user" }));
  qwDb.prepare("INSERT INTO message VALUES (?,?,?,?,?)").run("qw-sub-msg1", "qw-sub-t", 0, 0, JSON.stringify({ role: "user" }));
  qwDb.close();
  const qwHookDir = path.join(qwDir, "logs/hooks");
  fs.mkdirSync(qwHookDir, { recursive: true });
  const qwHookFile = path.join(qwHookDir, "alias-log.jsonl");
  fs.writeFileSync(qwHookFile, JSON.stringify({ sessionId: "desktop-alias-t", timestamp: new Date().toISOString(), type: "user", uuid: "u1", promptId: "qw-sub-msg1", message: { role: "user", content: "hi" } }) + "\n");
  const qwParentHookFile = path.join(qwHookDir, "parent-alias-log.jsonl");
  fs.writeFileSync(qwParentHookFile, JSON.stringify({ sessionId: "desktop-parent-alias", timestamp: new Date().toISOString(), type: "user", uuid: "up1", promptId: "qw-main-msg1", message: { role: "user", content: "parent hi" } }) + "\n");
  // Force unattributed log to have strictly newer mtime so it is scanned first
  const foreignLog = path.join(qwHookDir, "00-foreign-no-sid.jsonl");
  fs.writeFileSync(foreignLog, JSON.stringify({ timestamp: new Date().toISOString(), type: "user", uuid: "u0", promptId: "qw-main-msg1", message: { role: "user", content: "hi" } }) + "\n");
  const futureSec = Date.now() / 1000 + 60;
  fs.utimesSync(foreignLog, futureSec, futureSec);

  const qwJoin = await runHostScript("qwenwork", "tool-guard.js", {
    session_id: "desktop-alias-t", cwd: workspace,
    tool_name: "mcp__everos__everos_connector", tool_input: { action: "list" },
  }, env);
  assert.equal(qwJoin?.hookSpecificOutput?.permissionDecision, "deny", "qwenwork subagent must ignore foreign logs missing sessionId");
  const qwStatus = await runHostScript("qwenwork", "tool-guard.js", {
    session_id: "desktop-alias-t", cwd: workspace,
    tool_name: "mcp__everos__everos_status", tool_input: {},
  }, env);
  assert.equal(qwStatus?.hookSpecificOutput?.permissionDecision, "deny", "qwenwork subagent must deny everos_status");

  // Desktop parent alias /off does NOT block subagent reads, while parent targetPaused IS inherited via parent message -> Desktop hook log mapping
  writeState(path.join(home, ".everos2/plugins/qwenwork"), "desktop-parent-alias", {
    upload: false, paused: false, destination: "auto", connKey: connectionKey({ url: engine.url, key: KEY }),
  });
  const qwOffAllowed = await runHostScript("qwenwork", "tool-guard.js", {
    session_id: "desktop-alias-t", cwd: workspace, transcript_path: qwHookFile,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
  }, env);
  assert.notEqual(qwOffAllowed?.hookSpecificOutput?.permissionDecision, "deny", "qwenwork parent /off must not block subagent memory_search");

  writeState(path.join(home, ".everos2/plugins/qwenwork"), "desktop-parent-alias", {
    upload: true, targetPaused: true, destination: "auto", connKey: connectionKey({ url: engine.url, key: KEY }),
  });
  const qwInheritedPause = await runHostScript("qwenwork", "tool-guard.js", {
    session_id: "desktop-alias-t", cwd: workspace, transcript_path: qwHookFile,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
  }, env);
  assert.equal(qwInheritedPause?.hookSpecificOutput?.permissionDecision, "deny", "qwenwork subagent must inherit Desktop parent alias targetPaused");

  // 65 newer unrelated hook logs push target beyond MAX_HOOK_SCAN_FILES (64): write/setup tools fail closed
  const oldTarget = path.join(qwHookDir, "very-old-target.jsonl");
  fs.writeFileSync(oldTarget, JSON.stringify({ sessionId: "desktop-old-65", timestamp: new Date().toISOString(), type: "user", uuid: "uo1", promptId: "qw-sub-msg1", message: { role: "user", content: "old" } }) + "\n");
  fs.utimesSync(oldTarget, Date.now() / 1000 - 3600, Date.now() / 1000 - 3600);
  for (let i = 0; i < 65; i += 1) {
    const f = path.join(qwHookDir, `noise-${String(i).padStart(3, "0")}.jsonl`);
    fs.writeFileSync(f, JSON.stringify({ sessionId: `other-${i}`, timestamp: new Date().toISOString(), type: "user", uuid: `n${i}`, promptId: `np-${i}`, message: { role: "user", content: "noise" } }) + "\n");
  }
  const qwTruncatedDeny = await runHostScript("qwenwork", "tool-guard.js", {
    session_id: "desktop-old-65", cwd: workspace,
    tool_name: "mcp__everos__everos_join", tool_input: { code: "evr-inv-abc" },
  }, env);
  assert.equal(qwTruncatedDeny?.hookSpecificOutput?.permissionDecision, "deny", "qwenwork truncated 64-file scan must fail closed on non-read tools");
});

test("Node 20 sqlite3 CLI fallback isolates hostile ~/.sqliterc (.mode json / .nullvalue) without requiring node:sqlite", sqliteCliOpts, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-cli-"));
  const workspace = fs.realpathSync(home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // Hostile ~/.sqliterc that would break un-isolated sqlite3 CLI parsing
  fs.writeFileSync(path.join(home, ".sqliterc"), ".mode json\n.headers on\n.nullvalue NULL\n");

  const agyDir = path.join(home, ".gemini/antigravity-cli");
  fs.mkdirSync(agyDir, { recursive: true });
  const agyDbPath = path.join(agyDir, "conversation_summaries.db");
  execFileSync("sqlite3", [
    "-init", process.platform === "win32" ? "NUL" : "/dev/null",
    agyDbPath,
    "CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT);"
      + "INSERT INTO conversation_summaries VALUES ('agy-main-cli', NULL);"
      + "INSERT INTO conversation_summaries VALUES ('agy-empty-cli', '');"
      + "INSERT INTO conversation_summaries VALUES ('agy-sub-cli', 'agy-main-cli');",
  ]);

  const qwDir = path.join(home, ".qwenworkcn");
  const qwDbPath = flashFile(qwDir);
  fs.mkdirSync(path.dirname(qwDbPath), { recursive: true });
  execFileSync("sqlite3", [
    "-init", process.platform === "win32" ? "NUL" : "/dev/null",
    qwDbPath,
    "CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER);"
      + "CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);"
      + `INSERT INTO session VALUES ('qw-main-cli', '${workspace.replace(/'/g, "''")}', NULL, NULL, 0, 0);`
      + `INSERT INTO session VALUES ('qw-sub-cli', '${workspace.replace(/'/g, "''")}', 'qw-main-cli', NULL, 0, 0);`
      + "INSERT INTO message VALUES ('qw-main-m1', 'qw-main-cli', 0, 0, '{\"role\":\"user\"}');"
      + "INSERT INTO message VALUES ('qw-sub-m1', 'qw-sub-cli', 0, 0, '{\"role\":\"user\"}');",
  ]);
  const qwHookDir = path.join(qwDir, "logs/hooks");
  fs.mkdirSync(qwHookDir, { recursive: true });
  const qwParentCliLog = path.join(qwHookDir, "parent-cli.jsonl");
  fs.writeFileSync(
    qwParentCliLog,
    JSON.stringify({ sessionId: "qw-parent-alias-cli", timestamp: new Date().toISOString(), type: "user", uuid: "up1", promptId: "qw-main-m1", message: { role: "user", content: "main hi" } }) + "\n",
  );
  const qwSubCliLog = path.join(qwHookDir, "sub.jsonl");
  fs.writeFileSync(
    qwSubCliLog,
    JSON.stringify({ sessionId: "qw-alias-cli", timestamp: new Date().toISOString(), type: "user", uuid: "u1", promptId: "qw-sub-m1", message: { role: "user", content: "hi" } }) + "\n",
  );

  // Counting sqlite3 wrapper on PATH to prove normalizeFlash(scan, null) spawns 0
  // and normalizeHook(10 segments) batches into at most 1 sqlite3 CLI call.
  const realSqlite = execFileSync("which", ["sqlite3"], { encoding: "utf8" }).trim();
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const countFile = path.join(home, "sqlite3-calls.log");
  const wrapper = path.join(binDir, "sqlite3");
  fs.writeFileSync(wrapper, `#!/bin/sh\necho x >> ${JSON.stringify(countFile)}\nexec ${JSON.stringify(realSqlite)} "$@"\n`, { mode: 0o755 });

  const agyUrl = pathToFileURL(path.join(pluginsRoot, "antigravity/hooks/scripts/lib/hook-io.js")).href;
  const qwUrl = pathToFileURL(path.join(pluginsRoot, "qwenwork/hooks/scripts/lib/flash.mjs")).href;
  const out = execFileSync(process.execPath, [
    "--input-type=module", "-e",
    `
      import fs from "node:fs";
      process.getBuiltinModule = () => undefined;
      const { findParentConversation, isSubagentConversation } = await import(${JSON.stringify(agyUrl)});
      const { findFlashParent, inspectFlashSession, isFlashSubagent, normalizeFlash, normalizeHook } = await import(${JSON.stringify(qwUrl)});
      const count = () => fs.existsSync(${JSON.stringify(countFile)}) ? fs.readFileSync(${JSON.stringify(countFile)}, "utf8").trim().split("\\n").filter(Boolean).length : 0;

      // 1. normalizeFlash(scan, null) must NOT spawn sqlite3
      const beforeNull = count();
      const nullScan = { events: [{ kind: "segment", entries: [{ type: "user", uuid: "u1", promptId: "qw-sub-m1", sessionId: "qw-alias-cli", message: { role: "user", content: "hi" } }], entryIndices: [0] }] };
      normalizeFlash(nullScan, null);
      const spawnsOnNull = count() - beforeNull;

      // 2. normalizeHook with 10 segments (5 primary + 5 subagent) spawns sqlite3 AT MOST ONCE
      const beforeBatch = count();
      const batchScan = {
        events: Array.from({ length: 10 }, (_, i) => ({
          kind: "segment",
          entries: [{ type: "user", uuid: "u" + i, promptId: i % 2 === 0 ? "qw-main-m1" : "qw-sub-m1", sessionId: i % 2 === 0 ? "qw-main-cli" : "qw-sub-cli", message: { role: "user", content: "msg " + i } }],
          entryIndices: [i],
        })),
      };
      normalizeHook(batchScan, ${JSON.stringify(qwSubCliLog)});
      const spawnsOnBatch = count() - beforeBatch;
      const keptSegments = batchScan.events.filter((e) => e.entries.length > 0).length;

      console.log(JSON.stringify({
        agySub: isSubagentConversation({ conversationId: "agy-sub-cli" }),
        agySubParent: findParentConversation({ conversationId: "agy-sub-cli" }),
        agyMainNull: isSubagentConversation({ conversationId: "agy-main-cli" }),
        agyMainEmpty: isSubagentConversation({ conversationId: "agy-empty-cli" }),
        qwSubAlias: isFlashSubagent("qw-alias-cli", undefined, undefined),
        qwSubParent: findFlashParent("qw-alias-cli", undefined, undefined),
        qwUnionBoth: findFlashParent("qw-alias-cli", "qw-sub-m1", undefined),
        qwMissedPromptFallback: findFlashParent("qw-alias-cli", "nonexistent-prompt-id", ${JSON.stringify(qwSubCliLog)}),
        qwParentSessions: inspectFlashSession("qw-alias-cli", "qw-sub-m1", ${JSON.stringify(qwSubCliLog)}).parentSessions,
        qwMain: isFlashSubagent("qw-main-cli", undefined, undefined),
        spawnsOnNull,
        spawnsOnBatch,
        keptSegments,
      }));
    `,
  ], { env: { ...process.env, HOME: home, PATH: `${binDir}:${process.env.PATH}` }, encoding: "utf8", timeout: 10000 });
  assert.deepEqual(JSON.parse(out.trim()), {
    agySub: true,
    agySubParent: "agy-main-cli",
    agyMainNull: false,
    agyMainEmpty: false,
    qwSubAlias: true,
    qwSubParent: "qw-main-cli",
    qwUnionBoth: "qw-main-cli",
    qwMissedPromptFallback: "qw-main-cli",
    qwParentSessions: ["qw-parent-alias-cli", "qw-main-cli"],
    qwMain: false,
    spawnsOnNull: 0,
    spawnsOnBatch: 1,
    keptSegments: 5,
  });
});

test("Offline history import stays aligned with live filtering (WorkBuddy mixed sidechain, DSH parent_session_id, Hermes cron & delegate compression)", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-hist-"));
  const workspace = fs.realpathSync(home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const now = new Date().toISOString();

  // 1. WorkBuddy mixed primary + inline isSidechain transcript preserves primary in offline history import
  const wbFile = path.join(home, "wb-mixed.jsonl");
  const wbLines = [
    { type: "message", role: "user", id: "u1", sessionId: "wb-mixed", cwd: workspace, timestamp: now, content: "Primary task" },
    { type: "message", role: "user", id: "u-side", sessionId: "wb-mixed", cwd: "/other/dir", isSidechain: true, timestamp: now, content: "Subagent prompt" },
    { type: "message", role: "assistant", id: "a-side", sessionId: "wb-mixed", isSidechain: true, timestamp: now, content: "Subagent reply" },
    { type: "message", role: "assistant", id: "a1", sessionId: "wb-mixed", timestamp: now, content: "Primary answer" },
  ];
  fs.writeFileSync(wbFile, wbLines.map((r) => JSON.stringify(r)).join("\n") + "\n");
  async function* iterRows(arr) { for (const r of arr) yield r; }
  const wbMeta = await workBuddyMetadata(wbFile, workspace, iterRows(wbLines));
  assert.equal(wbMeta?.id, "wb-mixed");
  const wbSnap = readWorkBuddySnapshot({ id: "wb-mixed", file: wbFile, cwd: workspace, personal: false }, workspace);
  const wbMsgs = wbSnap.events.flatMap((e) => e.entries ?? []).map((e) => e.id);
  assert.deepEqual(wbMsgs, ["u1", "a1"], "WorkBuddy offline snapshot must keep primary messages and omit isSidechain rows");

  // 2. DSH history excludes snake_case parent_session_id headers
  const dshSessDir = path.join(home, ".dsh/sessions/p1/s-snake");
  fs.mkdirSync(dshSessDir, { recursive: true });
  fs.writeFileSync(path.join(dshSessDir, "session.v4.jsonl"), [
    JSON.stringify({ type: "session", version: 4, id: "s-snake", cwd: workspace, parent_session_id: "s-main" }),
    JSON.stringify({ type: "user/message", seq: 1, time: Date.now(), data: { id: "u1", content: "sub" } }),
  ].join("\n") + "\n");
  const dshFound = [];
  discoverDsh([path.join(home, ".dsh")], workspace, (_h, _f, meta) => dshFound.push(meta.id), { compressed: 0, unreadable: 0 });
  assert.deepEqual(dshFound, [], "DSH history must exclude snake_case parent_session_id subagents");

  // 3. Hermes history excludes source='cron' and compression continuations of delegated subagents
  if (sqlite) {
    const hermesDir = path.join(home, ".hermes");
    fs.mkdirSync(hermesDir, { recursive: true });
    const hDb = new sqlite.DatabaseSync(path.join(hermesDir, "state.db"));
    hDb.exec(`
      CREATE TABLE sessions(
        id TEXT PRIMARY KEY, source TEXT, user_id TEXT, model TEXT, model_config TEXT,
        system_prompt TEXT, parent_session_id TEXT, started_at REAL, ended_at REAL,
        end_reason TEXT, message_count INTEGER, tool_call_count INTEGER, input_tokens INTEGER,
        output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
        reasoning_tokens INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL,
        cost_status TEXT, title TEXT, hidden INTEGER DEFAULT 0, cwd TEXT, session_key TEXT
      );
      CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER);
    `);
    const ts = Date.now() / 1000;
    const ins = hDb.prepare("INSERT INTO sessions(id, source, model_config, parent_session_id, started_at, ended_at, end_reason, message_count, hidden, cwd) VALUES (?,?,?,?,?,?,?,?,0,?)");
    const insMsg = hDb.prepare("INSERT INTO messages(session_id, role, content, timestamp) VALUES (?,?,?,?)");
    ins.run("h-main", "cli", "{}", null, ts, ts + 1, "completed", 2, workspace);
    insMsg.run("h-main", "user", "Real task", ts);
    insMsg.run("h-main", "assistant", "Done", ts + 1);
    ins.run("h-main-branch", "cli", JSON.stringify({ _branched_from: "h-main" }), "h-main", ts + 2, ts + 3, "completed", 2, workspace);
    insMsg.run("h-main-branch", "user", "Branched user task", ts + 2);
    insMsg.run("h-main-branch", "assistant", "Branch reply", ts + 3);
    ins.run("h-cron", "cron", "{}", null, ts, ts + 1, "completed", 2, workspace);
    insMsg.run("h-cron", "user", "Cron prompt", ts);
    insMsg.run("h-cron", "assistant", "Cron reply", ts + 1);
    ins.run("h-del", "cli", JSON.stringify({ _delegate_from: "h-main" }), "h-main", ts, ts + 1, "compression", 2, workspace);
    ins.run("h-del-cmp", "cli", "{}", "h-del", ts + 2, ts + 3, "completed", 2, workspace);
    insMsg.run("h-del-cmp", "user", "Continued subagent", ts + 2);
    insMsg.run("h-del-cmp", "assistant", "Sub reply", ts + 3);
    ins.run("h-del-branch", "cli", JSON.stringify({ _branched_from: "h-del" }), "h-del", ts + 4, ts + 5, "completed", 2, workspace);
    insMsg.run("h-del-branch", "user", "Branched subagent", ts + 4);
    insMsg.run("h-del-branch", "assistant", "Sub branch reply", ts + 5);
    ins.run("h-del-reset", "cli", JSON.stringify({ _reset_from: "h-del" }), "h-del", ts + 6, ts + 7, "completed", 2, workspace);
    insMsg.run("h-del-reset", "user", "Reset subagent", ts + 6);
    insMsg.run("h-del-reset", "assistant", "Sub reset reply", ts + 7);
    hDb.close();
    const hermesFound = [];
    discoverHermes([hermesDir], workspace, (_h, _f, meta) => hermesFound.push(meta.id), { unreadable: 0 });
    assert.deepEqual(hermesFound.sort(), ["h-main", "h-main-branch"], "Hermes history must keep primary + primary branch and exclude cron + delegated compression/branch/reset children");
  }
});

test("Round 4 hardening: Pi credential safety, OpenCode/DSH sync-throw + CAS + ancestry, Claude shared-ID pause, and rotation merge", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r4-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  isolateProcessEnv(t, home, engine);
  const connKey = connectionKey({ url: engine.url, key: KEY });

  // 1. Pi --no-session private credential paste MUST be consumed locally ({ action: "handled" }), never leaked to LLM
  const piHandlers = new Map();
  const piCommands = new Map();
  everosPiExtension({
    on: (ev, fn) => piHandlers.set(ev, fn),
    registerTool: () => {},
    registerCommand: (name, def) => piCommands.set(name, def),
  });
  const notices = [];
  const piEphemeral = {
    cwd: workspace,
    ui: { notify: (msg) => notices.push(msg) },
    sessionManager: { getSessionId: () => "pi-ephemeral-cred", isPersisted: () => false },
  };
  const credHandled = await piHandlers.get("input")({ source: "interactive", text: "evk_live_secret_token_1234567890" }, piEphemeral);
  assert.deepEqual(credHandled, { action: "handled" }, "Pi --no-session must swallow pasted credentials before the model sees them");
  assert.ok(notices.some((m) => /persisted primary/i.test(m)));
  const webCmdHandled = await piHandlers.get("input")({ source: "interactive", text: "/everos:web" }, piEphemeral);
  assert.deepEqual(webCmdHandled, { action: "handled" });
  const normalPrompt = await piHandlers.get("input")({ source: "interactive", text: "Explain git rebase" }, piEphemeral);
  assert.equal(normalPrompt, undefined, "Pi --no-session normal chat must pass through untouched");
  const piStatus = await piCommands.get("everos").handler("status", piEphemeral);
  assert.match(piStatus, /subagent\/ephemeral/i);
  assert.equal(engine.requests.length, 0, "Pi --no-session input/status must make zero engine requests");
  assert.deepEqual(stateFilesIn(home), [], "Pi --no-session input/status must write zero state files");

  // 2. OpenCode: sync-throw in session.get fails closed on write tools & does NOT poison cache,
  //    multi-level P (/personal + /off) -> C -> G inheritance, direct isSubagent without parentID still fetches parent,
  //    and concurrent /everos:off during slow session.get cancels sync without deadlock.
  const ocDataDir = path.join(home, ".everos2/plugins/opencode");
  writeState(ocDataDir, "oc-root-off", { upload: false, paused: false, destination: "personal", connKey });
  let failSyncOnce = true;
  const ocSessions = {
    "oc-root-off": { id: "oc-root-off", parentID: null },
    "oc-mid": { id: "oc-mid", parentID: "oc-root-off" },
    "oc-leaf": { id: "oc-leaf", parentID: "oc-mid" },
    "oc-throw-rec": { id: "oc-throw-rec", parentID: "oc-root-off" },
    "oc-direct-noparent": { id: "oc-direct-noparent", parentID: "oc-root-off" },
  };
  const ocPlugin = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: ({ path: p }) => {
          if (p.id === "oc-throw-rec" && failSyncOnce) {
            failSyncOnce = false;
            throw new Error("sync transport failure");
          }
          return Promise.resolve({ data: ocSessions[p.id] ?? { id: p.id, parentID: null } });
        },
        messages: async () => ({ data: [] }),
      },
    },
  });
  await assert.rejects(
    () => ocPlugin["tool.execute.before"]({ sessionID: "oc-throw-rec", tool: "everos_join", args: { code: "c" } }, { args: { code: "c" } }),
    /could not verify this session's role/i,
    "OpenCode sync throw in session.get must fail closed on write/setup tools",
  );
  // After recovery, cache must NOT be poisoned: oc-throw-rec resolves as subagent and inherits oc-root-off personal scope
  await assert.rejects(
    () => ocPlugin["tool.execute.before"]({ sessionID: "oc-throw-rec", tool: "everos_board", args: {} }, { args: {} }),
    /personal mode/i,
    "OpenCode sync throw must not poison inFlightRoleQueries",
  );
  // 3-level ancestry P (/personal + /off) -> C -> G
  await assert.rejects(
    () => ocPlugin["tool.execute.before"]({ sessionID: "oc-leaf", tool: "everos_board", args: {} }, { args: {} }),
    /personal mode/i,
    "OpenCode grandchild must inherit root ancestor /personal",
  );
  // Direct isSubagent: true without parentID still queries API to discover parentID
  await assert.rejects(
    () => ocPlugin["tool.execute.before"]({ sessionID: "oc-direct-noparent", isSubagent: true, tool: "everos_board", args: {} }, { args: {} }),
    /personal mode/i,
    "OpenCode direct isSubagent without parentID must still fetch parentID for scope inheritance",
  );
  // Subagent /everos:status reflects inherited parent /off locally with zero engine calls
  const reqsBeforeOcStatus = engine.requests.length;
  await assert.rejects(
    () => ocPlugin["command.execute.before"]({ command: "everos:status", sessionID: "oc-leaf", arguments: "" }),
    /upload is off/i,
  );
  assert.equal(engine.requests.length, reqsBeforeOcStatus);

  // OpenCode concurrent /everos:off during slow session.get cancels /everos:sync without deadlock
  let releaseGet;
  let enteredGet;
  const getStarted = new Promise((r) => { enteredGet = r; });
  const ocCasPlugin = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: ({ path: p }) => {
          if (p.id === "oc-cas-main") {
            enteredGet();
            return new Promise((r) => { releaseGet = r; });
          }
          return Promise.resolve({ data: { id: p.id, parentID: null } });
        },
        messages: async () => ({ data: [{ info: { id: "m1", role: "user", time: { created: Date.now() } }, parts: [{ type: "text", text: "secret" }] }] }),
      },
    },
  });
  const pendingSync = assert.rejects(
    () => ocCasPlugin["command.execute.before"]({ command: "everos:sync", sessionID: "oc-cas-main", arguments: "" }),
    /cancelled/i,
  );
  await getStarted;
  await assert.rejects(
    () => ocCasPlugin["command.execute.before"]({ command: "everos:off", sessionID: "oc-cas-main", arguments: "" }),
    /upload is off/i,
  );
  releaseGet({ data: { id: "oc-cas-main", parentID: null } });
  await pendingSync;
  assert.equal(readStateDetail(ocDataDir, "oc-cas-main").state.upload, false);

  // 3. DSH: sync throw in readSession fails closed on write & doesn't poison cache + 3-level ancestry P (/personal) -> C -> G
  const dshDataDir = path.join(home, ".everos2/plugins/dsh");
  writeState(dshDataDir, "dsh-root-off", { upload: false, paused: false, destination: "personal", connKey });
  let dshThrowOnce = true;
  const dshMeta = {
    "dsh-root-off": { id: "dsh-root-off", origin: "user" },
    "dsh-mid": { id: "dsh-mid", origin: "subagent", parentSession: "dsh-root-off" },
    "dsh-leaf": { id: "dsh-leaf", origin: "subagent", parentSession: "dsh-mid" },
    "dsh-throw-rec": { id: "dsh-throw-rec", origin: "subagent", parentSession: "dsh-root-off" },
  };
  const dshEvents = new Map();
  dshPlugin.apply({
    on: (ev, fn) => dshEvents.set(ev, fn),
    sessionQuery: {
      readSession: (id) => {
        if (id === "dsh-throw-rec" && dshThrowOnce) {
          dshThrowOnce = false;
          throw new Error("sync query boom");
        }
        return Promise.resolve({ session: dshMeta[id] ?? { id, origin: "user" }, events: [] });
      },
    },
  });
  const dshFailClosed = await dshEvents.get("tools/pre-execute")(
    { name: "everos_task", args: {}, agent: { sessionId: "dsh-throw-rec", cwd: workspace } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(dshFailClosed?.kind, "deny", "DSH sync throw in readSession must fail closed on write tools");
  const dshRecovered = await dshEvents.get("tools/pre-execute")(
    { name: "everos_board", args: {}, agent: { sessionId: "dsh-throw-rec", cwd: workspace } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(dshRecovered?.kind, "deny");
  assert.match(dshRecovered.reason, /personal mode/i, "DSH sync throw must not poison inFlightRoleQueries");
  const dshGrandchild = await dshEvents.get("tools/pre-execute")(
    { name: "everos_board", args: {}, agent: { sessionId: "dsh-leaf", cwd: workspace } },
    async () => ({ kind: "allow" }),
  );
  assert.equal(dshGrandchild?.kind, "deny");
  assert.match(dshGrandchild.reason, /personal mode/i, "DSH grandchild must inherit root ancestor /personal");

  // 4. Claude Code shared-ID paused subagent: read stays scoped to project without session, write & caller_session_id spoof denied
  const ccDataDir = path.join(home, ".everos2/plugins/claude-code");
  writeState(ccDataDir, "cc-shared-paused", {
    upload: false, paused: true, destination: "auto", project: { id: "proj-1" }, connKey,
  });
  const ccPausedSubRead = await runHostScript("claude-code", "tool-guard.js", {
    session_id: "cc-shared-paused", agent_id: "sub-1", prompt_id: "turn-9", cwd: workspace,
    tool_name: "mcp__plugin_everos_everos__board", tool_input: { project_id: "current" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(ccPausedSubRead?.hookSpecificOutput?.updatedInput?.project_id, "proj-1", "subagent board under paused parent stays scoped to proj-1");
  assert.equal(ccPausedSubRead?.hookSpecificOutput?.updatedInput?.session, undefined, "subagent board must not receive session id");
  const ccPausedSubWrite = await runHostScript("claude-code", "tool-guard.js", {
    session_id: "cc-shared-paused", agent_id: "sub-1", prompt_id: "turn-9", cwd: workspace,
    tool_name: "mcp__plugin_everos_everos__push", tool_input: { project_id: "current" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(ccPausedSubWrite?.hookSpecificOutput?.permissionDecision, "deny", "subagent must still be denied write tools under paused parent");
  const ccSpoof = await runHostScript("claude-code", "tool-guard.js", {
    session_id: "cc-clean-sub", agent_id: "sub-1", cwd: workspace,
    tool_name: "mcp__plugin_everos_everos__memory_search", tool_input: { query: "x", caller_session_id: "sibling-session" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(ccSpoof?.hookSpecificOutput?.permissionDecision, "deny", "subagent must not spoof explicit caller_session_id");

  // 5. Key rotation (same url + same subject, rotated key) preserves parent boundProject & parent project:null overrides stale child
  const rotDataDir = path.join(home, "rot-state");
  const oldCfg = { dataDir: rotDataDir, url: engine.url, key: "evk_old_key_111", subject: "alice" };
  const newCfg = { dataDir: rotDataDir, url: engine.url, key: "evk_new_key_222", subject: "alice" };
  writeState(rotDataDir, "rot-parent", {
    upload: true, destination: "project", boundProject: { id: "proj-rot" }, connKey: connectionKey(oldCfg),
  });
  const rotEff = effectiveToolState(rotDataDir, "rot-child", {
    primary: false, parentSession: "rot-parent", connection: connectionKey(newCfg),
  });
  assert.equal(rotEff.ok, true);
  assert.equal(rotEff.state.boundProject?.id, "proj-rot", "same-subject key rotation must preserve parent boundProject");
  const rotScope = projectToolInput("board", { project_id: "current" }, "rot-child", newCfg, { primary: false, parentSession: "rot-parent" });
  assert.equal(rotScope.updatedInput?.project_id, "proj-rot");

  // Explicit parent project: null overrides stale child project cache
  writeState(rotDataDir, "null-parent", {
    upload: true, destination: "auto", project: null, initialProject: null, connKey: connectionKey(newCfg),
  });
  writeState(rotDataDir, "stale-child", {
    upload: true, destination: "auto", project: { id: "proj-stale" }, initialProject: "proj-stale", connKey: connectionKey(newCfg),
  });
  const nullScope = projectToolInput("board", { project_id: "current" }, "stale-child", newCfg, { primary: false, parentSession: "null-parent" });
  assert.match(nullScope.deny ?? "", /no team project/i, "explicit parent project:null must override stale child project cache");
  const rotAuth = authorizeTool("memory_search", { query: "x" }, "rot-child", newCfg, undefined, { primary: false, parentSession: "rot-parent" });
  assert.equal(rotAuth.deny, undefined);

  // 6. Corrupt Antigravity / QwenWork SQLite DB fails closed on non-read tools
  const corruptHome = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-corrupt-"));
  t.after(() => fs.rmSync(corruptHome, { recursive: true, force: true }));
  const corruptAgyDb = path.join(corruptHome, ".gemini/antigravity/conversation_summaries.db");
  fs.mkdirSync(path.dirname(corruptAgyDb), { recursive: true });
  fs.writeFileSync(corruptAgyDb, "NOT A VALID SQLITE DATABASE");
  const agyCorruptDeny = await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-unknown-corrupt", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "everos_join", Arguments: { code: "c" } } },
  }, { HOME: corruptHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(agyCorruptDeny?.decision, "deny", "corrupt Antigravity DB must fail closed on non-read tools");

  const corruptQwDb = flashFile(path.join(corruptHome, ".qwenworkcn"));
  fs.mkdirSync(path.dirname(corruptQwDb), { recursive: true });
  fs.writeFileSync(corruptQwDb, "NOT A VALID SQLITE DATABASE");
  const qwCorruptDeny = await runHostScript("qwenwork", "tool-guard.js", {
    session_id: "qw-unknown-corrupt", cwd: workspace,
    tool_name: "mcp__everos__everos_join", tool_input: { code: "c" },
  }, { HOME: corruptHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(qwCorruptDeny?.hookSpecificOutput?.permissionDecision, "deny", "corrupt QwenWork DB must fail closed on non-read tools");

  // 7. MCP Bridge uninitialized independent-ID subagent: omits X-EverOS-Anchors on personal search
  //    and does not re-inject caller session into current/board
  const mcpBefore = engine.only("POST", "/mcp").length;
  const mcpProc = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(pluginsRoot, "codex/mcp.js")], {
      cwd: workspace,
      env: { ...process.env, HOME: corruptHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY, EVEROS_NO_BROWSER: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "memory_search", arguments: { query: "personal fact" }, _meta: { "x-codex-turn-metadata": { thread_id: "uninit-sub-thread" } } },
    }) + "\n");
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "current", arguments: { entity: "svc", attr: "owner", project_id: "proj-1" }, _meta: { "x-codex-turn-metadata": { thread_id: "uninit-sub-thread" } } },
    }) + "\n");
    child.stdin.end();
  });
  assert.equal(mcpProc.code, 0, mcpProc.stderr);
  const mcpCalls = engine.only("POST", "/mcp").slice(mcpBefore);
  const searchReq = mcpCalls.find((r) => r.body?.params?.name === "memory_search");
  const currentReq = mcpCalls.find((r) => r.body?.params?.name === "current");
  assert.ok(searchReq, "MCP bridge must forward uninitialized personal memory_search");
  assert.equal(searchReq.anchors, undefined, "MCP bridge must omit X-EverOS-Anchors on uninitialized personal memory_search");
  assert.ok(currentReq, "MCP bridge must forward uninitialized current");
  assert.equal(currentReq.body.params.arguments.session, undefined, "MCP bridge must not inject session into uninitialized current");
});

test("Round 5 regression matrix: Bridge primary/shared-ID/in-flight, DSH pre-step CAS, unknown role, credentials, Codex G->C->O, QwenWork edges, and Hermes snapshot", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r5-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
  });
  isolateProcessEnv(t, home, engine);
  const connKey = connectionKey({ url: engine.url, key: KEY });

  const runBridge = (host, messages, envExtra = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(pluginsRoot, host, "mcp.js")], {
      cwd: workspace,
      env: { ...process.env, HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY, EVEROS_NO_BROWSER: "1", ...envExtra },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      const replies = stdout.trim() ? stdout.trim().split("\n").map((l) => JSON.parse(l)) : [];
      resolve({ code, stderr, replies });
    });
    for (const msg of messages) child.stdin.write(`${JSON.stringify(msg)}\n`);
    child.stdin.end();
  });

  // 1. B04 / Gemini B1: Primary PreToolUse -> metadata-free MCP Bridge succeeds for Cursor, Antigravity, WorkBuddy, QwenWork
  for (const host of ["cursor", "antigravity", "workbuddy", "qwenwork"]) {
    const hostDir = path.join(home, ".everos2/plugins", host);
    const sid = `${host}-primary-1`;
    writeState(hostDir, sid, {
      upload: true, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: sid, connKey,
    });
    let updatedArgs;
    if (host === "cursor") {
      const res = await runHostScript("cursor", "tool-guard.js", {
        hook_event_name: "preToolUse", conversation_id: sid, cwd: workspace,
        tool_name: "mcp_everos_board", tool_input: { project_id: "current" },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
      assert.equal(res?.permission, "allow", "cursor primary preToolUse must allow");
      updatedArgs = res.updated_input;
    } else if (host === "antigravity") {
      const res = await runHostScript("antigravity", "tool-guard.js", {
        conversationId: sid, cwd: workspace,
        toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "board", Arguments: { project_id: "current" } } },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
      assert.equal(res?.decision, "allow", "antigravity primary PreToolUse must allow");
      updatedArgs = res.overwrite.Arguments;
    } else {
      const res = await runHostScript(host, "tool-guard.js", {
        session_id: sid, cwd: workspace,
        tool_name: "mcp__everos__board", tool_input: { project_id: "current" },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
      updatedArgs = res?.hookSpecificOutput?.updatedInput;
    }
    assert.deepEqual(updatedArgs, { project_id: "proj-1", session: sid }, `${host} primary guard must bind project & session`);
    const beforeMcp = engine.only("POST", "/mcp").length;
    const br = await runBridge(host, [{
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "board", arguments: updatedArgs },
    }]);
    assert.equal(br.code, 0, `${host} bridge stderr: ${br.stderr}`);
    assert.equal(br.replies[0]?.result?.isError, undefined, `${host} primary bridge must NOT reject PreToolUse-bound read`);
    const forwarded = engine.only("POST", "/mcp").slice(beforeMcp);
    assert.equal(forwarded.length, 1, `${host} primary bridge must forward board call`);
    assert.deepEqual(forwarded[0].body.params.arguments, { project_id: "proj-1", session: sid });
  }

  // 2. B05 / DeepSeek B1: Claude Code shared-ID subagent PreToolUse -> Bridge must NOT re-inject caller_session_id
  const ccDir = path.join(home, ".everos2/plugins/claude-code");
  writeState(ccDir, "cc-shared-p", {
    upload: true, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: "cc-shared-p", connKey,
  });
  const ccParentFile = path.join(ccDir, "state", "cc-shared-p.json");
  const ccParentBefore = fs.readFileSync(ccParentFile, "utf8");
  const ccGuard = await runHostScript("claude-code", "tool-guard.js", {
    session_id: "cc-shared-p", agent_id: "sub-shared-1", cwd: workspace,
    tool_name: "mcp__plugin_everos_everos__memory_search", tool_input: { query: "arch", project_id: "current" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const ccSubArgs = ccGuard?.hookSpecificOutput?.updatedInput;
  assert.deepEqual(ccSubArgs, { query: "arch", project_id: "proj-1" });
  const ccMcpBefore = engine.only("POST", "/mcp").length;
  const ccBr = await runBridge("claude-code", [{
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "memory_search", arguments: ccSubArgs, _meta: { "claudecode/sessionId": "cc-shared-p" } },
  }]);
  assert.equal(ccBr.code, 0, ccBr.stderr);
  assert.equal(ccBr.replies[0]?.result?.isError, undefined);
  const ccForwarded = engine.only("POST", "/mcp").slice(ccMcpBefore);
  assert.equal(ccForwarded.length, 1);
  assert.equal(ccForwarded[0].body.params.arguments.caller_session_id, undefined, "Claude shared-ID subagent must not get caller_session_id re-injected by mcp.js");
  assert.equal(fs.readFileSync(ccParentFile, "utf8"), ccParentBefore, "Claude shared-ID subagent bridge read must not mutate parent state");

  // 3. DeepSeek B2: MCP Bridge in-flight /off -> /on discards stale response
  const http = await import("node:http");
  let releaseSlowMcp;
  let slowMcpEntered;
  const slowEnteredPromise = new Promise((r) => { slowMcpEntered = r; });
  const slowServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      slowMcpEntered();
      new Promise((r) => { releaseSlowMcp = r; }).then(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 9, result: { content: [{ type: "text", text: "LEAKED_DATA" }] } }));
      });
    });
  });
  await new Promise((r) => slowServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => slowServer.close(r)));
  const slowUrl = `http://127.0.0.1:${slowServer.address().port}`;
  const slowConnKey = connectionKey({ url: slowUrl, key: KEY });
  // Pure /off + privacyGen bump mid-flight (preserving scope) must SUCCEED;
  // scope flip to personal must DISCARD stale response.
  writeState(ccDir, "cc-inflight-off", { upload: true, privacyGen: 0, destination: "auto", connKey: slowConnKey });
  let slowOffEntered;
  const slowOffEnteredPromise = new Promise((r) => { slowOffEntered = r; });
  let releaseSlowOff;
  const slowOffServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      slowOffEntered();
      releaseSlowOff = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 10, result: { content: [{ type: "text", text: "OFF_OK" }] } }));
      };
    });
  });
  await new Promise((r) => slowOffServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => slowOffServer.close(r)));
  const slowOffUrl = `http://127.0.0.1:${slowOffServer.address().port}`;
  const slowOffConnKey = connectionKey({ url: slowOffUrl, key: KEY });
  writeState(ccDir, "cc-inflight-off", { upload: true, privacyGen: 0, destination: "auto", connKey: slowOffConnKey });
  const slowOffPromise = runBridge("claude-code", [{
    jsonrpc: "2.0", id: 10, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "ok" }, _meta: { "claudecode/sessionId": "cc-inflight-off" } },
  }], { EVEROS_URL: slowOffUrl });
  await slowOffEnteredPromise;
  writeState(ccDir, "cc-inflight-off", { upload: false, privacyGen: 2, destination: "auto", connKey: slowOffConnKey });
  releaseSlowOff();
  const slowOffRes = await slowOffPromise;
  assert.equal(slowOffRes.replies[0]?.result?.isError, undefined, "Bridge must allow pure /off + privacyGen bump mid-flight");
  assert.equal(slowOffRes.replies[0]?.result?.content?.[0]?.text, "OFF_OK");

  writeState(ccDir, "cc-inflight", { upload: true, privacyGen: 0, destination: "auto", connKey: slowConnKey });
  const slowBridgePromise = runBridge("claude-code", [{
    jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "secret" }, _meta: { "claudecode/sessionId": "cc-inflight" } },
  }], { EVEROS_URL: slowUrl });
  await slowEnteredPromise;
  // Flip to personal scope mid-flight: Bridge must discard stale response
  writeState(ccDir, "cc-inflight", { upload: true, privacyGen: 2, destination: "personal", connKey: slowConnKey });
  releaseSlowMcp();
  const slowRes = await slowBridgePromise;
  assert.equal(slowRes.replies[0]?.result?.isError, true, "Bridge must discard in-flight response after scope flip");
  assert.doesNotMatch(JSON.stringify(slowRes.replies[0]), /LEAKED_DATA/);

  // 4. B01: DSH agent/pre-step text /everos:on cannot override confirmed /everos-off
  const dshDir = path.join(home, ".everos2/plugins/dsh");
  let dshReleaseQuery;
  let dshEnteredQuery;
  const dshQueryGate = new Promise((r) => { dshEnteredQuery = r; });
  const dshEvents = new Map();
  const dshCommands = new Map();
  dshPlugin.apply({
    on: (ev, fn) => dshEvents.set(ev, fn),
    commands: {
      register: (def) => dshCommands.set(def.name, def),
      execute: async (agent, line, _args, signal) => {
        const name = line.trim().split(/\s+/)[0].replace(/^\//, "");
        const rawInput = line.trim().slice(name.length + 1);
        return dshCommands.get(name).handler({ agent, rawInput, signal });
      },
    },
    sessionQuery: {
      readSession: (id) => {
        if (id === "dsh-cas-prestep") {
          dshEnteredQuery();
          return new Promise((r) => { dshReleaseQuery = r; });
        }
        return Promise.resolve({ session: { id, origin: "user" }, events: [] });
      },
    },
  });
  const casAgent = { sessionId: "dsh-cas-prestep", cwd: workspace };
  const preStepOnPromise = dshEvents.get("agent/pre-step")(
    { agent: casAgent },
    async () => ({ kind: "enter", messages: [{ role: "user", source: { kind: "human" }, content: "/everos:on" }] }),
  );
  await dshQueryGate;
  const offRes = await dshCommands.get("everos-off").handler({ agent: casAgent, rawInput: "" });
  assert.equal(offRes.kind, "success");
  assert.equal(readStateDetail(dshDir, "dsh-cas-prestep").state.upload, false);
  const offGen = readStateDetail(dshDir, "dsh-cas-prestep").state.privacyGen;
  dshReleaseQuery({ session: { id: "dsh-cas-prestep", origin: "user" }, events: [] });
  await preStepOnPromise;
  assert.equal(readStateDetail(dshDir, "dsh-cas-prestep").state.upload, false, "Older text /everos:on must NOT overwrite confirmed /everos-off");
  assert.equal(readStateDetail(dshDir, "dsh-cas-prestep").state.privacyGen, offGen);

  // 5. B02 / DeepSeek B3 / Codex N01: OpenCode & DSH unknown role skips auto recall/capture & denies read tools + ancestor query error fails closed
  const ocDir = path.join(home, ".everos2/plugins/opencode");
  writeState(ocDir, "oc-root-b02", { upload: false, paused: false, destination: "auto", connKey });
  let ocMode = "throw";
  const ocB02 = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: ({ path: p }) => {
          if (p.id === "oc-unk") throw new Error("boom");
          if (p.id === "oc-malformed-null") return Promise.resolve({ data: null });
          if (p.id === "oc-malformed-empty") return Promise.resolve({ data: {} });
          if (p.id === "oc-malformed-other") return Promise.resolve({ data: { id: "wrong-id", parentID: null } });
          if (p.id === "oc-g-mid" && ocMode === "throw") throw new Error("mid boom");
          if (p.id === "oc-g-leaf") return Promise.resolve({ data: { id: "oc-g-leaf", parentID: "oc-g-mid" } });
          if (p.id === "oc-g-mid") return Promise.resolve({ data: { id: "oc-g-mid", parentID: "oc-root-b02" } });
          return Promise.resolve({ data: { id: p.id, parentID: null } });
        },
        messages: async () => ({ data: [] }),
      },
    },
  });
  const reqBeforeUnk = engine.requests.length;
  await ocB02["chat.message"]({ sessionID: "oc-unk" }, { parts: [{ type: "text", text: "sensitive prompt" }] });
  const sysOut = { system: [] };
  await ocB02["experimental.chat.system.transform"]({ sessionID: "oc-unk" }, sysOut);
  assert.equal(engine.requests.length, reqBeforeUnk, "OpenCode unknown role must NOT open sessions or recall");
  await assert.rejects(
    () => ocB02["tool.execute.before"]({ sessionID: "oc-unk", tool: "everos_memory_search", args: { query: "x", caller_session_id: "P" } }, { args: { query: "x", caller_session_id: "P" } }),
    /could not verify this session's role/i,
  );
  // Ancestor query error in G -> C -> O fails closed on read tool
  await assert.rejects(
    () => ocB02["tool.execute.before"]({ sessionID: "oc-g-leaf", tool: "everos_memory_search", args: { query: "x" } }, { args: { query: "x" } }),
    /could not verify parent session privacy/i,
  );
  // Malformed OpenCode responses fail closed (N01)
  for (const badId of ["oc-malformed-null", "oc-malformed-empty", "oc-malformed-other"]) {
    await assert.rejects(
      () => ocB02["tool.execute.before"]({ sessionID: badId, tool: "everos_task", args: {} }, { args: {} }),
      /could not verify this session's role/i,
      `Malformed session.get response (${badId}) must fail closed`,
    );
  }
  // OpenCode subagent chat.message intercepts private credentials (B06) & handles plain-text status (NB2)
  ocMode = "ok";
  await assert.rejects(
    () => ocB02["chat.message"]({ sessionID: "oc-g-leaf" }, { parts: [{ type: "text", text: "evk_live_secret_token_1234567890" }] }),
    /primary user session/i,
    "OpenCode subagent chat.message must consume private credentials",
  );
  await assert.rejects(
    () => ocB02["chat.message"]({ sessionID: "oc-g-leaf" }, { parts: [{ type: "text", text: "/everos:status" }] }),
    /upload is off/i,
    "OpenCode subagent plain-text /everos:status must report inherited /off",
  );

  // 6. B06 & N03: Codex ephemeral & DSH subagent intercept credentials; Pi /everos:profile public token handled
  const codexCred = await runHostScript("codex", "recall.js", {
    session_id: "codex-eph-1", transcript_path: null, cwd: workspace, prompt: "evk_live_secret_token_1234567890",
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(codexCred?.continue, false, "Codex ephemeral session must stop on private credential paste");
  const dshSubCred = await dshEvents.get("agent/pre-step")(
    { agent: { sessionId: "dsh-sub-cred", session: { header: { origin: "subagent", parentSession: "dsh-p" } }, cwd: workspace } },
    async () => ({ kind: "enter", messages: [{ role: "user", source: { kind: "human" }, content: "evk_live_secret_token_1234567890" }] }),
  );
  assert.deepEqual(dshSubCred, { kind: "reject" }, "DSH subagent pre-step must reject private credential paste");

  const piHandlers = new Map();
  const piCommands = new Map();
  everosPiExtension({
    on: (ev, fn) => piHandlers.set(ev, fn),
    registerTool: () => {},
    registerCommand: (name, def) => piCommands.set(name, def),
  });
  const piEph = { cwd: workspace, ui: { notify: () => {} }, sessionManager: { getSessionId: () => "pi-n03", isPersisted: () => false } };
  const piProf = await piHandlers.get("input")(
    { source: "interactive", text: "/everos:profile add here ABCDEFGHIJKLMNOPQRSTUVWXYZ" },
    piEph,
  );
  assert.deepEqual(piProf, { action: "handled" }, "Pi /everos:profile must not bypass via public invitation exemption");

  // 7. B08: Codex 3-level grandchild G -> C -> O allows search under root /off and inherits root targetPaused
  const codexDir = path.join(home, ".everos2/plugins/codex");
  const codexSessDir = path.join(home, ".codex/sessions/2026/12/23");
  fs.mkdirSync(codexSessDir, { recursive: true });
  writeState(codexDir, "codex-root-O", { upload: false, paused: false, destination: "auto", connKey });
  const cRollout = path.join(codexSessDir, "rollout-2026-12-23T01-00-00-codex-mid-C.jsonl");
  const gRollout = path.join(codexSessDir, "rollout-2026-12-23T01-01-00-codex-leaf-G.jsonl");
  fs.writeFileSync(cRollout, JSON.stringify({ type: "session_meta", payload: { id: "codex-mid-C", cwd: workspace, source: { subagent: { thread_spawn: { parent_thread_id: "codex-root-O" } } } } }) + "\n");
  fs.writeFileSync(gRollout, JSON.stringify({ type: "session_meta", payload: { id: "codex-leaf-G", cwd: workspace, source: { subagent: { thread_spawn: { parent_thread_id: "codex-mid-C" } } } } }) + "\n");
  const codexGrandchildOff = await runHostScript("codex", "tool-guard.js", {
    session_id: "codex-leaf-G", transcript_path: gRollout, cwd: workspace,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.notEqual(codexGrandchildOff?.hookSpecificOutput?.permissionDecision, "deny", "Codex grandchild G -> C -> O must not be blocked by root /off");

  writeState(codexDir, "codex-root-O", { upload: true, targetPaused: true, destination: "auto", connKey });
  const codexGrandchildDeny = await runHostScript("codex", "tool-guard.js", {
    session_id: "codex-leaf-G", transcript_path: gRollout, cwd: workspace,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(codexGrandchildDeny?.hookSpecificOutput?.permissionDecision, "deny", "Codex grandchild G -> C -> O must inherit root targetPaused");
  assert.match(codexGrandchildDeny.hookSpecificOutput.permissionDecisionReason, /previous EverOS identity/i);

  // 8. B09 / DeepSeek N4 / Gemini NB3: All 3 parent/child project override combinations
  const b09Dir = path.join(home, "b09-state");
  const b09Cfg = { dataDir: b09Dir, url: engine.url, key: KEY };
  writeState(b09Dir, "p-init-null", { upload: true, destination: "auto", initialProject: null, connKey });
  writeState(b09Dir, "c-auto-bad", { upload: true, destination: "auto", project: { id: "bad" }, connKey });
  assert.match(
    projectToolInput("board", { project_id: "current" }, "c-auto-bad", b09Cfg, { primary: false, parentSession: "p-init-null" }).deny ?? "",
    /no team project/i,
    "Parent { initialProject: null } must override child auto project cache",
  );
  writeState(b09Dir, "p-both-null", { upload: true, destination: "auto", project: null, initialProject: null, connKey });
  writeState(b09Dir, "c-manual-bad", { upload: true, destination: "project", boundProject: { id: "bad", name: "Bad" }, connKey });
  assert.match(
    projectToolInput("board", { project_id: "current" }, "c-manual-bad", b09Cfg, { primary: false, parentSession: "p-both-null" }).deny ?? "",
    /no team project/i,
    "Parent explicit no-project must override stale child manual boundProject",
  );
  writeState(b09Dir, "p-auto-demo", { upload: true, destination: "auto", project: { id: "demo", name: "Demo" }, connKey });
  const autoOverManual = projectToolInput("board", { project_id: "current" }, "c-manual-bad", b09Cfg, { primary: false, parentSession: "p-auto-demo" });
  assert.equal(autoOverManual.updatedInput?.project_id, "demo", "Parent auto project must override stale child manual boundProject");

  // 9. B11: JS invokeSessionTool discards response on mid-flight parent scope flip (destination -> personal)
  writeState(b09Dir, "inv-parent", { upload: true, privacyGen: 0, destination: "auto", connKey: slowConnKey });
  let releaseInv;
  let invEntered;
  const invGate = new Promise((r) => { invEntered = r; });
  const invServer = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      invEntered();
      new Promise((r) => { releaseInv = r; }).then(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "INV_LEAK" }] } }));
      });
    });
  });
  await new Promise((r) => invServer.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => invServer.close(r)));
  const invUrl = `http://127.0.0.1:${invServer.address().port}`;
  const invConn = connectionKey({ url: invUrl, key: KEY });
  writeState(b09Dir, "inv-parent", { upload: true, privacyGen: 0, destination: "auto", connKey: invConn });
  const invPromise = invokeSessionTool("memory_search", { query: "hi" }, {
    config: { dataDir: b09Dir, url: invUrl, key: KEY },
    cwd: workspace,
    hostSessionId: "inv-sub",
    primary: false,
    parentSession: ["inv-parent"],
  });
  await invGate;
  writeState(b09Dir, "inv-parent", { upload: true, privacyGen: 2, destination: "personal", connKey: invConn });
  releaseInv();
  const invRes = await invPromise;
  assert.equal(invRes.ok, false, "invokeSessionTool must discard response on mid-flight parent scope flip");
  assert.match(invRes.text, /privacy settings changed/i);

  // 10. DeepSeek N5: Corrupt destination / boundProject disk state fails closed
  const badStateFile = path.join(b09Dir, "state", "corrupt-dest.json");
  fs.writeFileSync(badStateFile, JSON.stringify({ upload: true, destination: "bogus" }));
  assert.equal(readStateDetail(b09Dir, "corrupt-dest").ok, false, "Invalid destination enum must fail closed");

  // 11. B12 (JS part): Pi --no-session /everos status does NOT create client.json.approvals/pi
  const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-pi-ro-"));
  t.after(() => fs.rmSync(sharedHome, { recursive: true, force: true }));
  const sharedCfgDir = path.join(sharedHome, ".config/everos2");
  fs.mkdirSync(sharedCfgDir, { recursive: true });
  fs.writeFileSync(path.join(sharedCfgDir, "client.json"), JSON.stringify({
    default: "shared",
    profiles: { shared: { url: engine.url, key: KEY } },
  }));
  const piRoOut = execFileSync(process.execPath, [
    "--input-type=module", "-e",
    `
      import everosPiExtension from ${JSON.stringify(pathToFileURL(path.join(pluginsRoot, "pi/index.js")).href)};
      const cmds = new Map();
      everosPiExtension({ on: () => {}, registerTool: () => {}, registerCommand: (n, d) => cmds.set(n, d) });
      const msg = await cmds.get("everos").handler("status", {
        cwd: ${JSON.stringify(sharedHome)},
        ui: { notify: () => {} },
        sessionManager: { getSessionId: () => "pi-ro-1", isPersisted: () => false },
      });
      console.log(msg);
    `,
  ], { env: { PATH: process.env.PATH, HOME: sharedHome }, encoding: "utf8", timeout: 10000 });
  assert.match(piRoOut, /subagent\/ephemeral/i);
  assert.equal(fs.existsSync(path.join(sharedCfgDir, "client.json.approvals")), false, "Pi status must not create approval files");

  // 12. B03 / B07 / B13 (SQLite-backed checks): QwenWork >64KB line, reverse truncation, explicit parent walk,
  //     SQLite-unavailable lifecycle fail-closed + diagnostic, and Hermes readHermesSnapshot/hermesStamp exclusion
  if (sqlite) {
    // 12a. B13: Hermes readHermesSnapshot & hermesStamp reject delegated branches & newly hidden ancestors
    const hDir = path.join(home, ".hermes-b13");
    fs.mkdirSync(hDir, { recursive: true });
    const hDbPath = path.join(hDir, "state.db");
    const hDb = new sqlite.DatabaseSync(hDbPath);
    hDb.exec(`
      CREATE TABLE sessions(
        id TEXT PRIMARY KEY, source TEXT, user_id TEXT, model TEXT, model_config TEXT,
        system_prompt TEXT, parent_session_id TEXT, started_at REAL, ended_at REAL,
        end_reason TEXT, message_count INTEGER, tool_call_count INTEGER, input_tokens INTEGER,
        output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
        reasoning_tokens INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL,
        cost_status TEXT, title TEXT, hidden INTEGER DEFAULT 0, cwd TEXT, session_key TEXT
      );
      CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL, token_count INTEGER);
    `);
    const ts = Date.now() / 1000;
    const insS = hDb.prepare("INSERT INTO sessions(id, source, model_config, parent_session_id, started_at, ended_at, end_reason, message_count, hidden, cwd) VALUES (?,?,?,?,?,?,?,?,?,?)");
    const insM = hDb.prepare("INSERT INTO messages(session_id, role, content, timestamp) VALUES (?,?,?,?)");
    insS.run("hm-root", "cli", "{}", null, ts, ts + 1, "completed", 2, 0, workspace);
    insM.run("hm-root", "user", "hi", ts);
    insM.run("hm-root", "assistant", "ok", ts + 1);
    insS.run("hm-del", "cli", JSON.stringify({ _delegate_from: "hm-root" }), "hm-root", ts + 2, ts + 3, "completed", 2, 0, workspace);
    insS.run("hm-del-br", "cli", JSON.stringify({ _branched_from: "hm-del" }), "hm-del", ts + 4, ts + 5, "completed", 2, 0, workspace);
    insM.run("hm-del-br", "user", "secret sub branch", ts + 4);
    insM.run("hm-del-br", "assistant", "reply", ts + 5);
    insS.run("hm-main-br", "cli", JSON.stringify({ _branched_from: "hm-root" }), "hm-root", ts + 6, ts + 7, "completed", 2, 0, workspace);
    insM.run("hm-main-br", "user", "normal branch", ts + 6);
    insM.run("hm-main-br", "assistant", "reply", ts + 7);
    const stampBeforeHide = hermesStamp({ file: hDbPath, id: "hm-main-br" });
    assert.equal(hermesStamp({ file: hDbPath, id: "hm-del-br" }), "excluded");
    assert.throws(() => readHermesSnapshot({ file: hDbPath, id: "hm-del-br", cwd: workspace }, workspace), /excluded/i);
    // Flip ancestor hm-root to hidden=1 after preview: stamp must change and snapshot must reject
    hDb.prepare("UPDATE sessions SET hidden = 1 WHERE id = 'hm-root'").run();
    assert.equal(hermesStamp({ file: hDbPath, id: "hm-main-br" }), "excluded");
    assert.notEqual(hermesStamp({ file: hDbPath, id: "hm-main-br" }), stampBeforeHide);
    assert.throws(() => readHermesSnapshot({ file: hDbPath, id: "hm-main-br", cwd: workspace }, workspace), /excluded/i);
    hDb.close();

    // 12b. B07: QwenWork >64KB first line, explicit stdin parent walk, and 65th parent alias reverse truncation
    const qwHome = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-qw-b07-"));
    t.after(() => fs.rmSync(qwHome, { recursive: true, force: true }));
    const qwDbPath = flashFile(path.join(qwHome, ".qwenworkcn"));
    fs.mkdirSync(path.dirname(qwDbPath), { recursive: true });
    const qwDb = new sqlite.DatabaseSync(qwDbPath);
    qwDb.exec(`
      CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    qwDb.prepare("INSERT INTO session VALUES (?,?,?,NULL,0,0)").run("qw-root", workspace, null);
    qwDb.prepare("INSERT INTO session VALUES (?,?,?,NULL,0,0)").run("qw-child", workspace, "qw-root");
    qwDb.prepare("INSERT INTO session VALUES (?,?,?,NULL,0,0)").run("qw-leaf", workspace, "qw-child");
    qwDb.prepare("INSERT INTO message VALUES (?,?,0,0,?)").run("m-root", "qw-root", JSON.stringify({ role: "user" }));
    qwDb.prepare("INSERT INTO message VALUES (?,?,0,0,?)").run("m-leaf", "qw-leaf", JSON.stringify({ role: "user" }));
    qwDb.close();
    const qwHooks = path.join(qwHome, ".qwenworkcn/logs/hooks");
    fs.mkdirSync(qwHooks, { recursive: true });
    const parentLog = path.join(qwHooks, "root-desktop.jsonl");
    fs.writeFileSync(parentLog, JSON.stringify({ sessionId: "desk-root-O", timestamp: new Date().toISOString(), type: "user", uuid: "u1", promptId: "m-root", message: { role: "user", content: "root" } }) + "\n");
    const bigLeafLog = path.join(qwHooks, "leaf-big.jsonl");
    fs.writeFileSync(bigLeafLog, JSON.stringify({ sessionId: "desk-leaf-big", timestamp: new Date().toISOString(), type: "user", uuid: "u2", promptId: "m-leaf", message: { role: "user", content: "X".repeat(70_000) } }) + "\n");
    writeState(path.join(qwHome, ".everos2/plugins/qwenwork"), "desk-root-O", { upload: false, paused: false, destination: "auto", connKey });
    const bigLineOff = await runHostScript("qwenwork", "tool-guard.js", {
      session_id: "desk-leaf-big", transcript_path: bigLeafLog, cwd: workspace,
      tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.notEqual(bigLineOff?.hookSpecificOutput?.permissionDecision, "deny", "QwenWork parent /off must not block subagent memory_search");

    writeState(path.join(qwHome, ".everos2/plugins/qwenwork"), "desk-root-O", { upload: true, targetPaused: true, destination: "auto", connKey });

    // >64KB first line must still identify subagent & inherit root Desktop alias targetPaused
    const bigLineDeny = await runHostScript("qwenwork", "tool-guard.js", {
      session_id: "desk-leaf-big", transcript_path: bigLeafLog, cwd: workspace,
      tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.equal(bigLineDeny?.hookSpecificOutput?.permissionDecision, "deny", "QwenWork >64KB first JSONL line must still resolve subagent and parent targetPaused");

    // Explicit stdin parent_session_id="qw-child" must STILL walk Flash ancestors + Desktop alias O
    const stdinParentDeny = await runHostScript("qwenwork", "tool-guard.js", {
      session_id: "qw-leaf", parent_session_id: "qw-child", cwd: workspace,
      tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.equal(stdinParentDeny?.hookSpecificOutput?.permissionDecision, "deny", "QwenWork explicit stdin parent must still walk ancestors and Desktop alias");
    assert.match(stdinParentDeny.hookSpecificOutput.permissionDecisionReason, /previous EverOS identity/i);

    // With MAX_HOOK_SCAN_FILES = 512, pushing parentLog behind 65 files STILL finds desk-root-O and enforces targetPaused
    fs.utimesSync(parentLog, Date.now() / 1000 - 7200, Date.now() / 1000 - 7200);
    for (let i = 0; i < 65; i += 1) {
      fs.writeFileSync(path.join(qwHooks, `pad-${String(i).padStart(3, "0")}.jsonl`), JSON.stringify({ sessionId: `p${i}`, type: "user", promptId: `pm${i}`, message: { role: "user", content: "pad" } }) + "\n");
    }
    const foundAt65Deny = await runHostScript("qwenwork", "tool-guard.js", {
      session_id: "qw-leaf", prompt_id: "m-leaf", cwd: workspace,
      tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.equal(foundAt65Deny?.hookSpecificOutput?.permissionDecision, "deny", "QwenWork parent alias behind 65 files must still be found and enforce targetPaused");
    assert.match(foundAt65Deny.hookSpecificOutput.permissionDecisionReason, /previous EverOS identity/i);

    // 12c. B03: SQLite completely unavailable (no node:sqlite + empty PATH) fails closed on recall, SessionStart, normalizeHook, AND gives diagnostic on tool-guard
    // Uses async spawn (never execFileSync) so fake HTTP engine stays live on the parent event loop.
    const agyDb = path.join(qwHome, ".gemini/antigravity/conversation_summaries.db");
    fs.mkdirSync(path.dirname(agyDb), { recursive: true });
    const aDb = new sqlite.DatabaseSync(agyDb);
    aDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT); INSERT INTO conversation_summaries VALUES ('agy-s', 'agy-p');");
    aDb.close();
    const preload = path.join(qwHome, "disable-sqlite.mjs");
    fs.writeFileSync(preload, "process.getBuiltinModule = () => undefined;\n");
    const runNoSqlite = (host, script, stdinObj) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        "--import", pathToFileURL(preload).href,
        path.join(pluginsRoot, host, "hooks/scripts", script),
      ], {
        env: { HOME: qwHome, PATH: "", EVEROS_URL: engine.url, EVEROS_KEY: KEY },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", reject);
      child.on("close", (code) => {
        try {
          assert.equal(code, 0, `${host}/${script} failed: ${stderr}`);
          resolve(stdout.trim() ? JSON.parse(stdout) : null);
        } catch (err) {
          reject(err);
        }
      });
      child.stdin.end(JSON.stringify(stdinObj));
    });
    const beforeNoSqlReqs = engine.requests.length;
    assert.equal(await runNoSqlite("qwenwork", "recall.js", { session_id: "qw-leaf", prompt_id: "m-leaf", prompt: "secret prompt", cwd: workspace }), null);
    assert.equal(await runNoSqlite("antigravity", "recall.js", { conversationId: "agy-s", lastUserInput: "secret prompt", cwd: workspace }), null);
    assert.equal(engine.requests.length, beforeNoSqlReqs, "SQLite-unavailable recall must make zero engine requests");
    const qwPersonalBlocked = await runNoSqlite("qwenwork", "recall.js", { session_id: "qw-leaf", prompt_id: "m-leaf", prompt: "/everos:personal", cwd: workspace });
    assert.equal(qwPersonalBlocked?.continue, false, "SQLite-unavailable /everos:personal must be denied");
    assert.match(qwPersonalBlocked.stopReason, /SQLite is unavailable/i);
    const agyToolDiag = await runNoSqlite("antigravity", "tool-guard.js", {
      conversationId: "agy-root-no-cli", cwd: workspace,
      toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "everos_join", Arguments: { code: "c" } } },
    });
    assert.equal(agyToolDiag?.decision, "deny");
    assert.match(agyToolDiag.reason, /SQLite is unavailable/i, "Missing SQLite must give clear diagnostic, not false subagent error");
    // QwenWork normalizeHook CLI failure fails closed (hides unverified segments)
    const normClosed = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        "--import", pathToFileURL(preload).href,
        "--input-type=module", "-e",
        `
          import { normalizeHook } from ${JSON.stringify(pathToFileURL(path.join(pluginsRoot, "qwenwork/hooks/scripts/lib/flash.mjs")).href)};
          const scan = { events: [{ kind: "segment", entries: [{ type: "user", uuid: "u1", promptId: "m-leaf", sessionId: "qw-leaf", message: { role: "user", content: "subagent turn" } }], entryIndices: [0] }] };
          normalizeHook(scan, ${JSON.stringify(bigLeafLog)});
          console.log(scan.events[0].entries.length);
        `,
      ], { env: { HOME: qwHome, PATH: "" }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(stderr));
        else resolve(stdout.trim());
      });
    });
    assert.equal(normClosed, "0", "QwenWork normalizeHook must hide segments when SQLite CLI fails");
  }
});

test("Round 7 regression matrix: B01-B05, DeepSeek B1-B4, Gemini B1-B7, and strict non-tautological checks", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r7-"));
  const workspace = fs.realpathSync(home);
  const TEAM_MCP_TOOLS = new Set([
    "read", "board", "current", "decide", "push", "wiki_create", "task",
    "task_create", "task_update", "task_handoff", "task_deliver", "tasks",
    "task_brief", "navigation", "wiki_index", "wiki_read", "wiki_search",
    "search", "source", "retract", "resolve", "cards", "inbox",
  ]);
  const strictSessionMcp = (params, { sessions }) => {
    const name = params?.name;
    const args = params?.arguments ?? {};
    const isProjectSearch = name === "memory_search"
      && typeof args.project_id === "string"
      && args.project_id !== ""
      && args.project_id !== "*";
    const isTeamTool = TEAM_MCP_TOOLS.has(name);
    const sid = isProjectSearch ? args.caller_session_id : (isTeamTool ? args.session : null);
    if (sid) {
      const held = sessions.get(sid);
      if (!held) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: "not_found", message: "Calling session not found. Refresh the session." }) }],
        };
      }
      if (!held.project_id) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: "forbidden", message: "A personal session cannot use team tools." }) }],
        };
      }
    }
    return { isError: false, content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name, args }) }] };
  };

  let onMcpHook = null;
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    mcpFn: (params, ctx) => {
      onMcpHook?.(params, ctx);
      return strictSessionMcp(params, ctx);
    },
  });
  isolateProcessEnv(t, home, engine);
  const connKey = connectionKey({ url: engine.url, key: KEY });

  const runBridge = (host, messages, envOverride = {}) => new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: home, EVEROS_NO_BROWSER: "1", ...envOverride };
    for (const [k, v] of Object.entries(envOverride)) {
      if (v === undefined) delete env[k];
    }
    const child = spawn(process.execPath, [path.join(pluginsRoot, host, "mcp.js")], {
      cwd: workspace,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      const replies = stdout.trim() ? stdout.trim().split("\n").map((l) => JSON.parse(l)) : [];
      resolve({ code, stderr, replies });
    });
    for (const msg of messages) child.stdin.write(`${JSON.stringify(msg)}\n`);
    child.stdin.end();
  });

  // 1. Codex B01 / N02: Manual boundProject write survives concurrent `project` cache population (verifying callback + SID); real /off flip warns to verify before retrying
  const ocDataDir = path.join(home, ".everos2/plugins/opencode");
  const ocManualCfg = { url: engine.url, key: KEY, dataDir: ocDataDir, subject: "alice", profile: "default", memory: "all" };
  const ocManualConnKey = connectionKey(ocManualCfg);
  writeState(ocDataDir, "oc-manual-proj", {
    upload: true, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: "oc-manual-proj", connKey: ocManualConnKey,
  });
  engine.sessions.set("oc-manual-proj", { project_id: "proj-1" });
  let cacheFillCalls = 0;
  let cacheFillSid = null;
  onMcpHook = (params) => {
    if (params.name === "push" && params.arguments?.session === "oc-manual-proj") {
      cacheFillCalls += 1;
      cacheFillSid = params.arguments.session;
      // Simulate concurrent recall/capture populating `project` cache mid-flight
      writeState(ocDataDir, "oc-manual-proj", {
        upload: true, destination: "project", boundProject: { id: "proj-1", name: "Demo" },
        project: { id: "proj-1", name: "Demo" }, engineSessionId: "oc-manual-proj", connKey: ocManualConnKey,
      });
    }
  };
  const cacheFillRes = await invokeSessionTool("push", { kind: "fact", content: "hi", project_id: "proj-1" }, {
    config: ocManualCfg,
    cwd: workspace, hostSessionId: "oc-manual-proj", primary: true,
  });
  onMcpHook = null;
  assert.equal(cacheFillCalls, 1, "cache-fill hook must actually execute during push");
  assert.equal(cacheFillSid, "oc-manual-proj");
  assert.equal(readStateDetail(ocDataDir, "oc-manual-proj").state.project?.id, "proj-1");
  assert.equal(cacheFillRes.ok, true, "manual boundProject write must NOT fail when project cache fills mid-flight");

  // Pure /off + privacyGen bump during write (preserving project binding) SUCCEEDS;
  // real scope flip (e.g. to personal) during write emits verify-before-retrying warning (NOT blind retry).
  const ccDataDir = path.join(home, ".everos2/plugins/claude-code");
  writeState(ccDataDir, "cc-write-pure-off", {
    upload: true, privacyGen: 1, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: "cc-write-pure-off", connKey,
  });
  engine.sessions.set("cc-write-pure-off", { project_id: "proj-1" });
  let pureOffWriteHits = 0;
  onMcpHook = (params) => {
    if (params.name === "push" && params.arguments?.session === "cc-write-pure-off") {
      pureOffWriteHits += 1;
      writeState(ccDataDir, "cc-write-pure-off", {
        upload: false, privacyGen: 2, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: "cc-write-pure-off", connKey,
      });
    }
  };
  const pureOffWriteBridge = await runBridge("claude-code", [{
    jsonrpc: "2.0", id: 100, method: "tools/call",
    params: { name: "push", arguments: { kind: "fact", content: "mutating-off", project_id: "proj-1" }, _meta: { "claudecode/sessionId": "cc-write-pure-off" } },
  }]);
  onMcpHook = null;
  assert.equal(pureOffWriteHits, 1, "pure /off write flip callback must have fired once");
  assert.equal(readStateDetail(ccDataDir, "cc-write-pure-off").state.upload, false);
  assert.equal(readStateDetail(ccDataDir, "cc-write-pure-off").state.privacyGen, 2);
  assert.equal(pureOffWriteBridge.replies[0]?.result?.isError, false, "pure /off + privacyGen bump preserving project binding must allow in-flight write");

  writeState(ccDataDir, "cc-write-flip", {
    upload: true, privacyGen: 1, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: "cc-write-flip", connKey,
  });
  engine.sessions.set("cc-write-flip", { project_id: "proj-1" });
  onMcpHook = (params) => {
    if (params.name === "push" && params.arguments?.session === "cc-write-flip") {
      writeState(ccDataDir, "cc-write-flip", { upload: true, privacyGen: 2, destination: "personal", connKey });
    }
  };
  const flipWriteBridge = await runBridge("claude-code", [{
    jsonrpc: "2.0", id: 101, method: "tools/call",
    params: { name: "push", arguments: { kind: "fact", content: "mutating", project_id: "proj-1" }, _meta: { "claudecode/sessionId": "cc-write-flip" } },
  }]);
  onMcpHook = null;
  assert.equal(flipWriteBridge.replies[0]?.result?.isError, true);
  assert.match(flipWriteBridge.replies[0].result.content[0].text, /verify whether it took effect before retrying/i);

  // 2. Codex B02: strictSessionMcp proves primary metadata-free bridge self-heals on 404 Calling session not found for ALL 4 hosts, while subagent NEVER opens a session
  for (const host of ["cursor", "antigravity", "workbuddy", "qwenwork"]) {
    engine.sessions.clear();
    const hostDir = path.join(home, ".everos2/plugins", host);
    const sid = `${host}-cold-prim`;
    writeState(hostDir, sid, {
      upload: true, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: sid, connKey,
    });
    let updatedBoard;
    let updatedSearch;
    if (host === "cursor") {
      updatedBoard = (await runHostScript("cursor", "tool-guard.js", {
        hook_event_name: "preToolUse", conversation_id: sid, cwd: workspace,
        tool_name: "mcp_everos_board", tool_input: { project_id: "current" },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).updated_input;
    } else if (host === "antigravity") {
      updatedBoard = (await runHostScript("antigravity", "tool-guard.js", {
        conversationId: sid, cwd: workspace,
        toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "board", Arguments: { project_id: "current" } } },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).overwrite.Arguments;
    } else {
      updatedBoard = (await runHostScript(host, "tool-guard.js", {
        session_id: sid, cwd: workspace, tool_name: "mcp__everos__board", tool_input: { project_id: "current" },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).hookSpecificOutput.updatedInput;
    }
    const boardRes = await runBridge(host, [{
      jsonrpc: "2.0", id: 201, method: "tools/call",
      params: { name: "board", arguments: updatedBoard },
    }]);
    assert.equal(boardRes.replies[0]?.result?.isError, false, `${host} primary board must self-heal cold engine session`);
    assert.ok(engine.sessions.has(sid), `${host} primary board must open engine session on 404`);

    // Also verify project-scoped memory_search self-heals on cold engine
    engine.sessions.clear();
    if (host === "cursor") {
      updatedSearch = (await runHostScript("cursor", "tool-guard.js", {
        hook_event_name: "preToolUse", conversation_id: sid, cwd: workspace,
        tool_name: "mcp_everos_memory_search", tool_input: { query: "test", project_id: "proj-1" },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).updated_input;
    } else if (host === "antigravity") {
      updatedSearch = (await runHostScript("antigravity", "tool-guard.js", {
        conversationId: sid, cwd: workspace,
        toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "test", project_id: "proj-1" } } },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).overwrite.Arguments;
    } else {
      updatedSearch = (await runHostScript(host, "tool-guard.js", {
        session_id: sid, cwd: workspace, tool_name: "mcp__everos__memory_search", tool_input: { query: "test", project_id: "proj-1" },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).hookSpecificOutput.updatedInput;
    }
    const searchRes = await runBridge(host, [{
      jsonrpc: "2.0", id: 202, method: "tools/call",
      params: { name: "memory_search", arguments: updatedSearch },
    }]);
    assert.equal(searchRes.replies[0]?.result?.isError, false, `${host} primary memory_search must self-heal cold engine session`);
    assert.ok(engine.sessions.has(sid), `${host} primary memory_search must open engine session on 404`);
  }

  // 3. DeepSeek B2: Metadata-free host primary PreToolUse -> mcp.js allows pure mid-flight /off
  // (preserving scope) and discards response on mid-flight scope change (/personal).
  for (const host of ["cursor", "antigravity"]) {
    const hostDir = path.join(home, ".everos2/plugins", host);
    const sidOff = `${host}-inflight-pure-off`;
    writeState(hostDir, sidOff, {
      upload: true, privacyGen: 1, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: sidOff, connKey,
    });
    engine.sessions.set(sidOff, { project_id: "proj-1" });
    const updatedOff = host === "cursor"
      ? (await runHostScript("cursor", "tool-guard.js", {
          hook_event_name: "preToolUse", conversation_id: sidOff, cwd: workspace,
          tool_name: "mcp_everos_board", tool_input: { project_id: "current" },
        }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).updated_input
      : (await runHostScript("antigravity", "tool-guard.js", {
          conversationId: sidOff, cwd: workspace,
          toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "board", Arguments: { project_id: "current" } } },
        }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).overwrite.Arguments;
    let pureOffBoardHits = 0;
    onMcpHook = (params) => {
      if (params.name === "board" && params.arguments?.session === sidOff) {
        pureOffBoardHits += 1;
        writeState(hostDir, sidOff, {
          upload: false, privacyGen: 2, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: sidOff, connKey,
        });
      }
    };
    const resOff = await runBridge(host, [{
      jsonrpc: "2.0", id: 202, method: "tools/call",
      params: { name: "board", arguments: updatedOff },
    }]);
    onMcpHook = null;
    assert.equal(pureOffBoardHits, 1, `${host} pure /off board flip callback must have fired once`);
    assert.equal(readStateDetail(hostDir, sidOff).state.upload, false);
    assert.equal(readStateDetail(hostDir, sidOff).state.privacyGen, 2);
    assert.equal(resOff.replies[0]?.result?.isError, false, `${host} primary mcp.js must allow pure mid-flight /everos:off preserving project binding`);

    const sid = `${host}-inflight-scope`;
    writeState(hostDir, sid, {
      upload: true, privacyGen: 1, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: sid, connKey,
    });
    engine.sessions.set(sid, { project_id: "proj-1" });
    const updated = host === "cursor"
      ? (await runHostScript("cursor", "tool-guard.js", {
          hook_event_name: "preToolUse", conversation_id: sid, cwd: workspace,
          tool_name: "mcp_everos_board", tool_input: { project_id: "current" },
        }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).updated_input
      : (await runHostScript("antigravity", "tool-guard.js", {
          conversationId: sid, cwd: workspace,
          toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "board", Arguments: { project_id: "current" } } },
        }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY })).overwrite.Arguments;
    onMcpHook = (params) => {
      if (params.name === "board" && params.arguments?.session === sid) {
        writeState(hostDir, sid, { upload: true, privacyGen: 3, destination: "personal", connKey });
      }
    };
    const res = await runBridge(host, [{
      jsonrpc: "2.0", id: 203, method: "tools/call",
      params: { name: "board", arguments: updated },
    }]);
    onMcpHook = null;
    assert.equal(res.replies[0]?.result?.isError, true, `${host} primary mcp.js must discard response on mid-flight scope flip`);
    assert.match(res.replies[0].result.content[0].text, /personal mode|privacy settings changed/i);
  }

  // 4. Codex B03: OpenCode SDK 1.18+ root session omitting parentID still seals & ends activity when post-delete session.get returns 404
  let ocDeleted = false;
  const oc118 = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: async ({ path: p }) => {
          if (ocDeleted) return { error: { status: 404 } };
          return { data: { id: p.id, title: "SDK 1.18 root without parentID" } };
        },
      },
    },
  });
  await oc118["chat.message"]({ sessionID: "ses_sdk118_root", messageID: "m1" }, { parts: [{ type: "text", text: "Root SDK 1.18 turn" }] });
  await oc118["experimental.chat.system.transform"]({ sessionID: "ses_sdk118_root" }, { system: [] });
  await oc118.event({ event: { type: "message.updated", properties: { info: { id: "a1", sessionID: "ses_sdk118_root", role: "assistant" }, parts: [{ type: "text", text: "Answer." }] } } });
  await oc118.event({ event: { type: "session.idle", properties: { sessionID: "ses_sdk118_root" } } });
  const addsBeforeDel = engine.only("POST", "/api/v3/memories/add").length;
  const endActBeforeDel = engine.requests.filter((r) => (r.path ?? r.url ?? "").includes("/activity/end")).length;
  ocDeleted = true;
  await oc118.event({ event: { type: "session.deleted", properties: { sessionID: "ses_sdk118_root" } } });
  const addsAfterDel = engine.only("POST", "/api/v3/memories/add");
  assert.ok(addsAfterDel.length > addsBeforeDel, "SDK 1.18 root session.deleted must still seal even when post-delete session.get returns 404");
  assert.equal(addsAfterDel.at(-1).body.end_of_session, true);
  assert.ok(
    engine.requests.filter((r) => (r.path ?? r.url ?? "").includes("/activity/end")).length > endActBeforeDel,
    "SDK 1.18 root session.deleted must still call endActivity",
  );

  // 5. DeepSeek B1 / Gemini B2: WorkBuddy subagent UserPromptSubmit stops credentials & setup commands (both workspace and cwd="/")
  for (const cwd of [workspace, "/"]) {
    const wbCred = await runHostScript("workbuddy", "recall.js", {
      session_id: "wb-sub-1", agent_id: "sub-wb", cwd, prompt: "here is evk_secret_token_1234567890",
    }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.equal(wbCred?.continue, false, `WorkBuddy subagent must stop credential on cwd=${cwd}`);
    assert.match(wbCred.stopReason, /primary user session/i);
    const wbWeb = await runHostScript("workbuddy", "recall.js", {
      session_id: "wb-sub-1", agent_id: "sub-wb", cwd, prompt: "everos web 123456",
    }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.equal(wbWeb?.continue, false, `WorkBuddy subagent must stop everos web on cwd=${cwd}`);
    const wbNormal = await runHostScript("workbuddy", "recall.js", {
      session_id: "wb-sub-1", agent_id: "sub-wb", cwd, prompt: "ordinary subagent question",
    }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.equal(wbNormal, null, `WorkBuddy subagent must skip normal recall on cwd=${cwd}`);
  }

  // 6. DeepSeek B3: Primary /everos:profile list does NOT set hadOffGap or protectHistory
  const profRes = await runHostScript("claude-code", "recall.js", {
    session_id: "cc-prof-list", cwd: workspace, prompt: "/everos:profile list",
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(profRes?.continue, false);
  const profState = readStateDetail(ccDataDir, "cc-prof-list");
  assert.equal(Boolean(profState.state?.hadOffGap), false, "/everos:profile list must NOT set hadOffGap");
  assert.equal(Boolean(profState.state?.protectHistory), false, "/everos:profile list must NOT set protectHistory");

  // 7. Gemini B3: Fresh uninitialized primary Codex session calling mcp.js with its own caller_session_id succeeds
  engine.sessions.set("cx-fresh-prim", { project_id: "proj-1" });
  const cxFreshRes = await runBridge("codex", [{
    jsonrpc: "2.0", id: 301, method: "tools/call",
    params: {
      name: "memory_search",
      arguments: { query: "fresh primary", project_id: "proj-1", caller_session_id: "cx-fresh-prim" },
      _meta: { "x-codex-turn-metadata": { thread_id: "cx-fresh-prim" } },
    },
  }]);
  assert.equal(cxFreshRes.replies[0]?.result?.isError, false, "fresh uninitialized primary Codex session with caller_session_id must succeed");

  // 8. Gemini B4 + Gemini N4 #1: Cursor double-hook dedupe, cancelled subagent doesn't hijack primary, state/unknown.json doesn't poison Antigravity subagent
  const curDataDir = path.join(home, ".everos2/plugins/cursor");
  const curBridgeDir = path.join(curDataDir, "subagent-calls");
  fs.rmSync(curBridgeDir, { recursive: true, force: true });
  writeState(curDataDir, "cur-dedupe-1", {
    upload: true, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: "cur-dedupe-1", connKey,
  });
  const curPre = await runHostScript("cursor", "tool-guard.js", {
    hook_event_name: "preToolUse", conversation_id: "cur-dedupe-1", cwd: workspace,
    tool_name: "mcp_everos_board", tool_input: { project_id: "current" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  await runHostScript("cursor", "tool-guard.js", {
    hook_event_name: "beforeMCPExecution", conversation_id: "cur-dedupe-1", cwd: workspace,
    tool_name: "mcp_everos_board", tool_input: curPre.updated_input,
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const claimFiles = fs.existsSync(curBridgeDir) ? fs.readdirSync(curBridgeDir).filter((f) => f.endsWith(".json")) : [];
  assert.equal(claimFiles.length, 1, "Cursor preToolUse + beforeMCPExecution must dedupe into a single bridge claim");

  // Cancelled subagent claim followed by primary claim: mcp.js picks newest (primary) and opens session on cold engine
  const agyDataDir = path.join(home, ".everos2/plugins/antigravity");
  writeState(agyDataDir, "unknown", { upload: false, targetPaused: true, destination: "personal", connKey });
  writeState(agyDataDir, "agy-prim-ok", {
    upload: true, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: "agy-prim-ok", connKey,
  });
  writeState(agyDataDir, "agy-parent-ok", {
    upload: true, destination: "project", boundProject: { id: "proj-1", name: "Demo" }, engineSessionId: "agy-parent-ok", connKey,
  });
  // Subagent claim (cancelled before MCP)
  await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-sub-cancelled", parentConversationId: "agy-parent-ok", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "board", Arguments: { project_id: "proj-1" } } },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  // Followed by primary claim with same args
  await new Promise((r) => setTimeout(r, 15));
  const agyPrimGuard = await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-prim-ok", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "board", Arguments: { project_id: "proj-1" } } },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  engine.sessions.clear();
  const agyPrimAfterCancelledSub = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 303, method: "tools/call",
    params: { name: "board", arguments: agyPrimGuard.overwrite.Arguments },
  }]);
  assert.equal(agyPrimAfterCancelledSub.replies[0]?.result?.isError, false, "primary call after cancelled subagent claim must match newest primary claim and succeed");
  assert.ok(engine.sessions.has("agy-prim-ok"), "primary call matched newest claim and self-healed session");
  // Subagent read with state/unknown.json=off must NOT be poisoned by state/unknown.json
  await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-sub-clean", parentConversationId: "agy-parent-ok", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "board", Arguments: { project_id: "proj-1", section: "tasks" } } },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const agySubNotPoisoned = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 302, method: "tools/call",
    params: { name: "board", arguments: { project_id: "proj-1", section: "tasks" } },
  }]);
  assert.equal(agySubNotPoisoned.replies[0]?.result?.isError, false, "state/unknown.json upload:false must NOT poison Antigravity subagent with bridge claim");

  // 9. Gemini B6 + Gemini N3 + Codex B04: DSH AsyncLocalStorage concurrent baselines, /everos-on corrupt recovery, hung readSession timeout
  const dshEvents = new Map();
  const dshCommands = new Map();
  let releaseDelayedPreStep;
  const delayedPreStepReady = new Promise((r) => { releaseDelayedPreStep = r; });
  let hangReadSession = false;
  const dshCtx = {
    on: (ev, fn) => dshEvents.set(ev, fn),
    commands: {
      register: (def) => dshCommands.set(def.name, def),
      execute: async (agent, line, _args, signal) => {
        const [, rawName, ...rest] = line.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/) ?? [];
        if (rawName === "everos-on" && releaseDelayedPreStep) {
          await delayedPreStepReady;
        }
        return dshCommands.get(rawName).handler({ agent, rawInput: rest[0] ? ` ${rest[0]}` : "", signal });
      },
    },
    sessionQuery: {
      readSession: (sid) => {
        if (hangReadSession) return new Promise(() => {});
        return { session: { id: sid, header: { origin: "human", cwd: workspace } }, events: [] };
      },
    },
  };
  dshPlugin.apply(dshCtx);
  const dshDataDir = path.join(home, ".everos2/plugins/dsh");
  const dshAgent = { sessionId: "dsh-als-1", cwd: workspace, session: { id: "dsh-als-1", header: { origin: "human", cwd: workspace } } };
  writeState(dshDataDir, "dsh-als-1", { upload: false, paused: false, privacyGen: 1, destination: "auto", connKey });
  // Start text /everos:on (captures privacyGen=1 baseline via AsyncLocalStorage)
  const textOnPromise = dshEvents.get("agent/pre-step")(
    { agent: dshAgent },
    async () => ({ kind: "enter", messages: [{ role: "user", source: { kind: "human" }, content: "/everos:on" }] }),
  );
  await new Promise((r) => setTimeout(r, 20));
  // While text /everos:on is parked, run /everos-off (bumps privacyGen to 2) and direct /everos-on
  const offRes = await dshCommands.get("everos-off").handler({ agent: dshAgent, rawInput: "" });
  assert.equal(offRes.kind, "success");
  const directOnRes = await dshCommands.get("everos-on").handler({ agent: dshAgent, rawInput: "" });
  assert.equal(directOnRes.kind, "success", "direct /everos-on must NOT inherit text /everos:on's stale baseline");
  // Now turn off again (gen 4) and release the old text /everos:on — it must see its own stale gen=1 baseline and abort!
  await dshCommands.get("everos-off").handler({ agent: dshAgent, rawInput: "" });
  releaseDelayedPreStep();
  await textOnPromise;
  assert.equal(readStateDetail(dshDataDir, "dsh-als-1").state.upload, false, "stale text /everos:on must NOT override newer /everos-off");

  // Gemini N3: /everos-on recovers corrupt state file
  fs.mkdirSync(path.join(dshDataDir, "state"), { recursive: true });
  fs.writeFileSync(path.join(dshDataDir, "state/dsh-corrupt.json"), "{broken");
  const corruptAgent = { sessionId: "dsh-corrupt", cwd: workspace, session: { id: "dsh-corrupt", header: { origin: "human", cwd: workspace } } };
  const recoverRes = await dshCommands.get("everos-on").handler({ agent: corruptAgent, rawInput: "" });
  assert.equal(recoverRes.kind, "success", "DSH /everos-on must recover corrupt state file");
  assert.equal(readStateDetail(dshDataDir, "dsh-corrupt").state.upload, true);

  // Codex B04: Hung sessionQuery.readSession during bindHistory/scanCompactions times out cleanly
  const hangAgent = { sessionId: "dsh-hang", cwd: workspace, session: { id: "dsh-hang", header: { origin: "human", cwd: workspace } } };
  await dshCommands.get("everos-off").handler({ agent: hangAgent, rawInput: "" });
  // Cache primary role first so /everos-on reaches scanCompactions -> bindHistory reader
  await dshCommands.get("everos-status").handler({ agent: hangAgent, rawInput: "" });
  hangReadSession = true;
  const t0 = Date.now();
  const hangRes = await dshCommands.get("everos-on").handler({ agent: hangAgent, rawInput: "" });
  const elapsed = Date.now() - t0;
  hangReadSession = false;
  assert.equal(hangRes.kind, "error", "DSH /everos-on must fail cleanly when readSession hangs");
  assert.match(hangRes.text, /timed out/i);
  assert.ok(elapsed < 8000, `hung readSession must time out promptly (took ${elapsed}ms)`);

  // 10. Gemini B7: Corrupt Codex leaf rollout fails closed (unresolved=true), while missing file (ENOENT) still works as fresh primary
  const cxCorruptFile = path.join(home, "rollout-corrupt.jsonl");
  fs.writeFileSync(cxCorruptFile, "{not-valid-json\n");
  const cxCorruptGuard = await runHostScript("codex", "tool-guard.js", {
    session_id: "cx-corrupt-leaf", cwd: workspace, transcript_path: cxCorruptFile,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(cxCorruptGuard?.hookSpecificOutput?.permissionDecision, "deny", "corrupt Codex leaf rollout must fail closed on tool-guard");
  const cxCorruptPersonal = await runHostScript("codex", "recall.js", {
    session_id: "cx-corrupt-leaf", cwd: workspace, transcript_path: cxCorruptFile, prompt: "$everos:personal",
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(cxCorruptPersonal?.continue, false, "corrupt Codex leaf rollout must block $everos:personal");
  const cxCorruptOff = await runHostScript("codex", "recall.js", {
    session_id: "cx-corrupt-leaf", cwd: workspace, transcript_path: cxCorruptFile, prompt: "$everos:off",
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(cxCorruptOff?.continue, false);
  assert.equal(readStateDetail(path.join(home, ".everos2/plugins/codex"), "cx-corrupt-leaf").state.upload, false, "$everos:off must still succeed on corrupt Codex rollout");
  const cxCorruptStart = await runHostScript("codex", "session-start.js", {
    session_id: "cx-corrupt-leaf", cwd: workspace, transcript_path: cxCorruptFile,
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(cxCorruptStart, null, "corrupt Codex leaf rollout must skip SessionStart");
  const cxMissingGuard = await runHostScript("codex", "tool-guard.js", {
    session_id: "cx-enoent-prim", cwd: workspace, transcript_path: path.join(home, "does-not-exist-yet.jsonl"),
    tool_name: "mcp__everos__board", tool_input: { project_id: "proj-1" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.notEqual(cxMissingGuard?.hookSpecificOutput?.permissionDecision, "deny", "ENOENT Codex rollout must still allow brand-new primary");

  // 11. Codex B05 / DeepSeek B4 / Gemini B5: Shared client.json WITHOUT EVEROS_KEY — ZERO client.json.approvals/<host> writes across subagents; primary DOES write approval
  const cleanHome = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-ro-"));
  t.after(() => fs.rmSync(cleanHome, { recursive: true, force: true }));
  const sharedCfgDir = path.join(cleanHome, ".config/everos2");
  fs.mkdirSync(sharedCfgDir, { recursive: true });
  const sharedCfgFile = path.join(sharedCfgDir, "client.json");
  fs.writeFileSync(sharedCfgFile, JSON.stringify({
    default: "default",
    current: "default",
    url: engine.url,
    key: KEY,
    subject: "alice",
    profiles: { default: { url: engine.url, key: KEY, subject: "alice" } },
    assistants: {},
  }));
  const approvalsDir = `${sharedCfgFile}.approvals`;
  const noKeyEnv = { HOME: cleanHome, EVEROS_URL: undefined, EVEROS_KEY: undefined };
  const runCleanHook = (host, script, stdinObj) => new Promise((resolve, reject) => {
    const childEnv = { ...process.env, HOME: cleanHome };
    delete childEnv.EVEROS_URL;
    delete childEnv.EVEROS_KEY;
    delete childEnv.PLUGIN_DATA;
    delete childEnv.CLAUDE_PLUGIN_DATA;
    const child = spawn(process.execPath, [path.join(pluginsRoot, host, "hooks/scripts", script)], {
      env: childEnv, stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      assert.equal(code, 0, `${host}/${script} failed: ${stderr}`);
      resolve(stdout.trim() ? JSON.parse(stdout) : null);
    });
    child.stdin.end(JSON.stringify(stdinObj));
  });

  // Hook hosts: subagents must write ZERO approval receipts
  await runCleanHook("claude-code", "session-start.js", { session_id: "s-sub", agent_id: "a1", cwd: workspace });
  await runCleanHook("claude-code", "recall.js", { session_id: "s-sub", agent_id: "a1", cwd: workspace, prompt: "hi" });
  await runCleanHook("claude-code", "tool-guard.js", { session_id: "s-sub", agent_id: "a1", cwd: workspace, tool_name: "mcp__everos__board", tool_input: { project_id: "proj-1" } });
  await runCleanHook("claude-code", "capture.js", { session_id: "s-sub", agent_id: "a1", cwd: workspace });
  await runCleanHook("claude-code", "flush.js", { session_id: "s-sub", agent_id: "a1", cwd: workspace });
  assert.equal(fs.existsSync(path.join(approvalsDir, "claude-code")), false, "Claude Code subagent hooks must NOT create client.json.approvals/claude-code");

  await runCleanHook("cursor", "session-start.js", { conversation_id: "cur-s", agent_id: "a1", cwd: workspace });
  await runCleanHook("cursor", "tool-guard.js", { hook_event_name: "preToolUse", conversation_id: "cur-s", agent_id: "a1", cwd: workspace, tool_name: "mcp_everos_board", tool_input: { project_id: "proj-1" } });
  assert.equal(fs.existsSync(path.join(approvalsDir, "cursor")), false, "Cursor subagent hooks must NOT create client.json.approvals/cursor");

  await runCleanHook("antigravity", "session-start.js", { conversationId: "ag-s", parentConversationId: "ag-p", cwd: workspace });
  await runCleanHook("antigravity", "tool-guard.js", { conversationId: "ag-s", parentConversationId: "ag-p", cwd: workspace, toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "board", Arguments: { project_id: "proj-1" } } } });
  assert.equal(fs.existsSync(path.join(approvalsDir, "antigravity")), false, "Antigravity subagent hooks must NOT create client.json.approvals/antigravity");

  await runCleanHook("workbuddy", "recall.js", { session_id: "wb-s", agent_id: "a1", cwd: workspace, prompt: "evk_secret_token_123456" });
  assert.equal(fs.existsSync(path.join(approvalsDir, "workbuddy")), false, "WorkBuddy subagent hooks must NOT create client.json.approvals/workbuddy");

  // Codex mcp.js subagent read + primary everos_status must write ZERO approval receipts
  await runCleanHook("codex", "tool-guard.js", { session_id: "cx-sub-ro", agent_id: "a1", cwd: workspace, tool_name: "mcp__everos__board", tool_input: { project_id: "proj-1" } });
  await runBridge("codex", [
    { jsonrpc: "2.0", id: 401, method: "tools/call", params: { name: "board", arguments: { project_id: "proj-1" }, _meta: { "x-codex-turn-metadata": { thread_id: "cx-sub-ro" } } } },
    { jsonrpc: "2.0", id: 402, method: "tools/call", params: { name: "everos_status", arguments: {}, _meta: { "x-codex-turn-metadata": { thread_id: "cx-prim-status" } } } },
  ], noKeyEnv);
  assert.equal(fs.existsSync(path.join(approvalsDir, "codex")), false, "Codex subagent bridge & primary everos_status must NOT create client.json.approvals/codex");

  // In-process OpenCode & DSH under cleanHome without EVEROS_KEY
  const prevHome2 = process.env.HOME;
  const prevUrl2 = process.env.EVEROS_URL;
  const prevKey2 = process.env.EVEROS_KEY;
  process.env.HOME = cleanHome;
  delete process.env.EVEROS_URL;
  delete process.env.EVEROS_KEY;
  try {
    const ocRo = await EverosPlugin({
      directory: workspace,
      client: { session: { get: async ({ path: p }) => ({ data: { id: p.id, parentID: "oc-p" } }) } },
    });
    await ocRo.event({ event: { type: "session.created", properties: { info: { id: "oc-sub-ro", parentID: "oc-p" } } } });
    await ocRo.event({ event: { type: "session.idle", properties: { sessionID: "oc-sub-ro" } } });
    await assert.rejects(() => ocRo["command.execute.before"]({ command: "everos:sync", sessionID: "oc-sub-ro", arguments: "" }), /primary/i);
    assert.equal(fs.existsSync(path.join(approvalsDir, "opencode")), false, "OpenCode subagent events/commands must NOT create client.json.approvals/opencode");

    const dshRoEvents = new Map();
    const dshRoCmds = new Map();
    dshPlugin.apply({
      on: (ev, fn) => dshRoEvents.set(ev, fn),
      commands: { register: (def) => dshRoCmds.set(def.name, def) },
      sessionQuery: { readSession: (sid) => ({ session: { id: sid, header: { origin: "subagent", parentSession: "dsh-p" } }, events: [] }) },
    });
    const dshSubSess = { id: "dsh-sub-ro", meta: { cwd: workspace } };
    dshRoEvents.get("session/event")(dshSubSess, { type: "user/message", seq: 1, time: Date.now(), data: { id: "u1", source: "human", content: "sub" } });
    dshRoEvents.get("session/event")(dshSubSess, { type: "turn/end", seq: 2, time: Date.now(), data: { turn: 1 } });
    await dshRoEvents.get("session/flush")(dshSubSess);
    await dshRoCmds.get("everos-sync").handler({ agent: { sessionId: "dsh-sub-ro", cwd: workspace }, rawInput: "" });
    assert.equal(fs.existsSync(path.join(approvalsDir, "dsh")), false, "DSH subagent events/commands must NOT create client.json.approvals/dsh");
  } finally {
    process.env.HOME = prevHome2;
    process.env.EVEROS_URL = prevUrl2;
    process.env.EVEROS_KEY = prevKey2;
  }
  // Control assertion: primary SessionStart DOES create client.json.approvals/claude-code (proves test harness is non-tautological)
  await runCleanHook("claude-code", "session-start.js", { session_id: "s-prim-real", cwd: workspace });
  assert.equal(fs.existsSync(path.join(approvalsDir, "claude-code")), true, "primary SessionStart must still create client.json.approvals/claude-code");

  // 12. Gemini B1 + DeepSeek N1 + Gemini N1 + DeepSeek N9 + Gemini N2 (SQLite hosts & history)
  if (sqlite) {
    const qwHome = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r7-qw-"));
    t.after(() => fs.rmSync(qwHome, { recursive: true, force: true }));
    const qwDbPath = path.join(qwHome, ".qwenworkcn/.harness/flash-cli/qwenwork/qwenwork.db");
    fs.mkdirSync(path.dirname(qwDbPath), { recursive: true });
    const qdb = new sqlite.DatabaseSync(qwDbPath);
    qdb.exec(`
      CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, revert TEXT);
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    // Root with 2 user rows; child -> root; old-65 -> root; missing-row grandparent G_MISSING -> mid -> leaf
    qdb.prepare("INSERT INTO session VALUES (?,?,?,0,0,NULL)").run("qw-root-multi", null, workspace);
    qdb.prepare("INSERT INTO session VALUES (?,?,?,0,0,NULL)").run("qw-old-65", "qw-root-multi", workspace);
    qdb.prepare("INSERT INTO session VALUES (?,?,?,0,0,NULL)").run("qw-mid-missing", "G_MISSING_ROW", workspace);
    qdb.prepare("INSERT INTO session VALUES (?,?,?,0,0,NULL)").run("qw-leaf-missing", "qw-mid-missing", workspace);
    qdb.prepare("INSERT INTO message VALUES (?,?,1,1,?)").run("m-root-second", "qw-root-multi", JSON.stringify({ role: "user" }));
    qdb.prepare("INSERT INTO message VALUES (?,?,1,1,?)").run("m-old-65", "qw-old-65", JSON.stringify({ role: "user" }));
    qdb.prepare("INSERT INTO message VALUES (?,?,1,1,?)").run("m-leaf-missing", "qw-leaf-missing", JSON.stringify({ role: "user" }));
    qdb.close();

    const qwHooks = path.join(qwHome, ".qwenworkcn/logs/hooks");
    fs.mkdirSync(qwHooks, { recursive: true });
    // DeepSeek N1: parent hook log has turn 1 ("m-root-first") then turn 2 ("m-root-second") — reverse lookup must scan ALL user rows
    const parentMultiLog = path.join(qwHooks, "desk-multi.jsonl");
    fs.writeFileSync(parentMultiLog, [
      JSON.stringify({ sessionId: "desk-parent-multi", type: "user", uuid: "u1", promptId: "m-root-first", message: { role: "user", content: "turn 1" } }),
      JSON.stringify({ sessionId: "desk-parent-multi", type: "user", uuid: "u2", promptId: "m-root-second", message: { role: "user", content: "turn 2" } }),
    ].join("\n") + "\n");
    const oldSubLog = path.join(qwHooks, "desktop-old-65.jsonl");
    fs.writeFileSync(oldSubLog, JSON.stringify({ sessionId: "desktop-old-65", type: "user", uuid: "u3", promptId: "m-old-65", message: { role: "user", content: "sub" } }) + "\n");
    fs.utimesSync(oldSubLog, Date.now() / 1000 - 7200, Date.now() / 1000 - 7200);
    // 65 unrelated historical hook logs
    for (let i = 0; i < 65; i += 1) {
      fs.writeFileSync(path.join(qwHooks, `hist-${String(i).padStart(3, "0")}.jsonl`), JSON.stringify({ sessionId: `h${i}`, type: "user", promptId: `hp${i}`, message: { role: "user", content: "x" } }) + "\n");
    }
    const qwDataDir = path.join(qwHome, ".everos2/plugins/qwenwork");
    writeState(qwDataDir, "desk-parent-multi", { upload: true, targetPaused: true, destination: "auto", connKey });
    writeState(qwDataDir, "G_MISSING_ROW", { upload: true, targetPaused: true, destination: "auto", connKey });

    // Gemini B1: Brand-new primary session with 65 historical logs MUST succeed on SessionStart, recall, and tool-guard
    const newPrimStart = await runHostScript("qwenwork", "session-start.js", {
      session_id: "brand-new-prim-65", cwd: workspace,
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.ok(newPrimStart !== null, "QwenWork brand-new primary SessionStart must succeed with 65 historical hook logs");
    const newPrimStatus = await runHostScript("qwenwork", "recall.js", {
      session_id: "brand-new-prim-65", cwd: workspace, prompt: "everos status",
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.match(newPrimStatus?.stopReason ?? "", /EverOS/i);
    assert.doesNotMatch(newPrimStatus?.stopReason ?? "", /could not verify session identity/i);
    const newPrimGuard = await runHostScript("qwenwork", "tool-guard.js", {
      session_id: "brand-new-prim-65", cwd: workspace, tool_name: "mcp__everos__everos_status", tool_input: {},
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.notEqual(newPrimGuard?.hookSpecificOutput?.permissionDecision, "deny", "brand-new primary everos_status must NOT be denied with 65 historical hook logs");

    // Old subagent behind 65 historical logs + multi-row parent log (DeepSeek N1) MUST STILL be caught & inherit parent targetPaused!
    const oldSubDeny = await runHostScript("qwenwork", "tool-guard.js", {
      session_id: "desktop-old-65", cwd: workspace, tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.equal(oldSubDeny?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(oldSubDeny.hookSpecificOutput.permissionDecisionReason, /previous EverOS identity/i);

    // Gemini N1: Node 20 CLI fallback preserves terminal missing-row ancestor G_MISSING_ROW
    if (hasSqliteCli) {
      const preloadNoSqlite = path.join(qwHome, "no-node-sqlite.mjs");
      fs.writeFileSync(preloadNoSqlite, "process.getBuiltinModule = () => undefined;\n");
      const missingRowRes = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [
          "--import", pathToFileURL(preloadNoSqlite).href,
          path.join(pluginsRoot, "qwenwork/hooks/scripts/tool-guard.js"),
        ], {
          env: { ...process.env, HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        child.stdout.on("data", (d) => { stdout += d; });
        child.on("error", reject);
        child.on("close", () => resolve(stdout.trim() ? JSON.parse(stdout) : null));
        child.stdin.end(JSON.stringify({
          session_id: "qw-leaf-missing", prompt_id: "m-leaf-missing", cwd: workspace,
          tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
        }));
      });
      assert.equal(missingRowRes?.hookSpecificOutput?.permissionDecision, "deny", "Node 20 CLI fallback must preserve terminal missing-row ancestor G_MISSING_ROW");
      assert.match(missingRowRes.hookSpecificOutput.permissionDecisionReason, /previous EverOS identity/i);
    }

    // Push parentMultiLog past 512 files -> reverse alias truncation fails closed while brand-new primary STILL works
    fs.utimesSync(parentMultiLog, Date.now() / 1000 - 14400, Date.now() / 1000 - 14400);
    for (let i = 65; i < 520; i += 1) {
      fs.writeFileSync(path.join(qwHooks, `hist-${String(i).padStart(3, "0")}.jsonl`), JSON.stringify({ sessionId: `h${i}`, type: "user", promptId: `hp${i}`, message: { role: "user", content: "x" } }) + "\n");
    }
    const newPrim520 = await runHostScript("qwenwork", "tool-guard.js", {
      session_id: "brand-new-prim-520", cwd: workspace, tool_name: "mcp__everos__everos_status", tool_input: {},
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.notEqual(newPrim520?.hookSpecificOutput?.permissionDecision, "deny", "brand-new primary must STILL work even with 520 historical hook logs");
    const revTrunc520 = await runHostScript("qwenwork", "tool-guard.js", {
      session_id: "qw-old-65", prompt_id: "m-old-65", cwd: workspace,
      tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
    }, { HOME: qwHome, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    assert.equal(revTrunc520?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(revTrunc520.hookSpecificOutput.permissionDecisionReason, /parent session privacy/i);

    // Gemini N2 + DeepSeek N9: snapshot-time subagent exclusion for OpenCode & Cursor + Hermes exclusion ancestry stamp
    const ocDbPath = path.join(qwHome, "opencode.db");
    const ocdb = new sqlite.DatabaseSync(ocDbPath);
    ocdb.exec(`
      CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, revert TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    ocdb.prepare("INSERT INTO session VALUES ('oc-flip', 'oc-parent', ?, 'Sub', NULL, 1000, 1000)").run(workspace);
    ocdb.close();
    assert.equal(opencodeStamp({ file: ocDbPath, id: "oc-flip" }), "excluded");
    assert.throws(() => readOpenCodeSnapshot({ file: ocDbPath, id: "oc-flip" }, workspace), /excluded/i);

    const curMetaFile = path.join(qwHome, "cursor-meta.json");
    const curTrFile = path.join(qwHome, "cursor-tr.jsonl");
    fs.writeFileSync(curMetaFile, JSON.stringify({ cwd: workspace, parentSessionId: "cur-parent" }));
    fs.writeFileSync(curTrFile, JSON.stringify({ role: "user", content: "hi" }) + "\n");
    await assert.rejects(() => readCursorSnapshot({ file: curTrFile, metaFile: curMetaFile }, workspace), /excluded/i);

    const hDbPath = path.join(qwHome, "hermes-state.db");
    const hdb = new sqlite.DatabaseSync(hDbPath);
    hdb.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY, source TEXT, session_key TEXT, model_config TEXT, parent_session_id TEXT, started_at REAL, ended_at REAL, end_reason TEXT, cwd TEXT, title TEXT, last_activity_at REAL, hidden INTEGER, rewind_count INTEGER, transcript_revision INTEGER);
      CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, active INTEGER, compacted INTEGER);
    `);
    hdb.prepare("INSERT INTO sessions VALUES ('hp', 'cli', 'k1', '{}', NULL, 100, 200, 'branched', ?, 'P', 200, 0, 0, 0)").run(workspace);
    hdb.prepare("INSERT INTO sessions VALUES ('hc', 'cli', 'k1', ?, 'hp', 201, 300, NULL, ?, 'C', 300, 0, 0, 0)").run(JSON.stringify({ _branched_from: "hp" }), workspace);
    hdb.prepare("INSERT INTO messages VALUES (1, 'hc', 'user', 'hello', 250, 1, 0)").run();
    const s1 = hermesStamp({ file: hDbPath, id: "hc" });
    hdb.prepare("UPDATE sessions SET session_key = 'k2' WHERE id = 'hc'").run();
    const s2 = hermesStamp({ file: hDbPath, id: "hc" });
    hdb.close();
    assert.notEqual(s1, s2, "hermesStamp must change when branch/reset ancestry metadata (session_key) changes");
  }
});

test("Round 8 regression matrix: Codex B01/B02/N01-N05, DeepSeek B1/B2/N4, Gemini B1/B2/N2/N4", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r8-"));
  const workspace = fs.realpathSync(home);
  let onMcpCall = null;
  let onMcpDelayed = null;
  let delayNextMcp = false;
  let releaseDelayedMcp = null;
  const strictEngine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-B" },
    projects: [
      { id: "proj-A", name: "ManualA", access: "member" },
      { id: "proj-B", name: "WorkspaceB", access: "member" },
    ],
    projectNames: { "proj-A": "ManualA", "proj-B": "WorkspaceB" },
    mcpFn: async (params, { sessions }) => {
      onMcpCall?.(params);
      if (delayNextMcp) {
        delayNextMcp = false;
        await new Promise((r) => {
          releaseDelayedMcp = r;
          onMcpDelayed?.();
        });
      }
      const sid = params?.name === "memory_search" ? params?.arguments?.caller_session_id : params?.arguments?.session;
      if (sid && !sessions.has(sid)) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: "not_found", message: "Calling session not found. Refresh the session." }) }],
        };
      }
      return { isError: false, content: [{ type: "text", text: JSON.stringify({ ok: true, tool: params.name, args: params.arguments }) }] };
    },
  });
  isolateProcessEnv(t, home, strictEngine);

  const runBridge = (host, messages, opts = {}) => new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: home, EVEROS_NO_BROWSER: "1", ...(opts.env ?? {}) };
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (v === undefined) delete env[k];
    }
    const child = spawn(process.execPath, [path.join(pluginsRoot, host, "mcp.js")], {
      cwd: opts.cwd ?? workspace,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      const replies = stdout.trim() ? stdout.trim().split("\n").map((l) => JSON.parse(l)) : [];
      resolve({ code, stderr, replies });
    });
    for (const msg of messages) child.stdin.write(`${JSON.stringify(msg)}\n`);
    child.stdin.end();
  });

  // 1. Codex B01: Concurrent metadata-free Cursor sessions calling everos_session_project MUST NOT cross-bind A onto B
  const curDataDir = path.join(home, ".everos2/plugins/cursor");
  await runHostScript("cursor", "tool-guard.js", {
    hook_event_name: "preToolUse", conversation_id: "cur-sess-A", cwd: workspace,
    tool_name: "mcp_everos_everos_session_project", tool_input: { project_id: "proj-A" },
  }, { HOME: home, EVEROS_URL: strictEngine.url, EVEROS_KEY: KEY });
  await runHostScript("cursor", "tool-guard.js", {
    hook_event_name: "preToolUse", conversation_id: "cur-sess-B", cwd: workspace,
    tool_name: "mcp_everos_everos_session_project", tool_input: { project_id: "proj-A" },
  }, { HOME: home, EVEROS_URL: strictEngine.url, EVEROS_KEY: KEY });
  const curConcRes = await runBridge("cursor", [{
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "everos_session_project", arguments: { project_id: "proj-A" } },
  }]);
  assert.equal(curConcRes.replies[0]?.result?.isError, true, "concurrent Cursor everos_session_project must be rejected");
  assert.equal(readStateDetail(curDataDir, "cur-sess-A").missing, true, "session A must remain untouched");
  assert.equal(readStateDetail(curDataDir, "cur-sess-B").missing, true, "session B must NOT be bound by session A");

  // 2. DeepSeek B2: Concurrent Antigravity subagent + primary identical unscoped memory_search MUST be rejected (no privilege escalation)
  const agyDataDir = path.join(home, ".everos2/plugins/antigravity");
  const baseConnKey = connectionKey({ url: strictEngine.url, key: KEY });
  writeState(agyDataDir, "agy-parent-pers", { upload: true, destination: "personal", connKey: baseConnKey });
  writeState(agyDataDir, "agy-prim-proj", { upload: true, destination: "project", boundProject: { id: "proj-A", name: "ManualA" }, connKey: baseConnKey });
  await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-sub-race", parentConversationId: "agy-parent-pers", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "shared-query" } } },
  }, { HOME: home, EVEROS_URL: strictEngine.url, EVEROS_KEY: KEY });
  await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-prim-proj", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "shared-query" } } },
  }, { HOME: home, EVEROS_URL: strictEngine.url, EVEROS_KEY: KEY });
  const mcpBeforeRace = strictEngine.only("POST", "/mcp").length;
  const raceA = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "shared-query" } },
  }]);
  const raceB = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "shared-query" } },
  }]);
  assert.equal(raceA.replies[0]?.result?.isError, true, "first concurrent identical unscoped search must be rejected");
  assert.equal(raceB.replies[0]?.result?.isError, true, "second concurrent identical unscoped search must ALSO be rejected");
  assert.equal(strictEngine.only("POST", "/mcp").length, mcpBeforeRace, "ambiguous claims must send zero MCP requests");

  // 3. DeepSeek B1: PreToolUse claim survives >15s human approval delay (60s old < 5min TTL) and preserves personal omitAnchors
  const agyClaimsDir = path.join(agyDataDir, "subagent-calls");
  fs.rmSync(agyClaimsDir, { recursive: true, force: true });
  writeState(agyDataDir, "agy-pers-slow", { upload: true, destination: "personal", connKey: baseConnKey });
  await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-pers-slow", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "delayed-approval" } } },
  }, { HOME: home, EVEROS_URL: strictEngine.url, EVEROS_KEY: KEY });
  // Backdate the recorded claim by 60 seconds (> old 15s TTL, < new 5min TTL)
  const [slowClaimName] = fs.readdirSync(agyClaimsDir).filter((f) => f.endsWith(".json"));
  assert.ok(slowClaimName);
  const oldTs = Date.now() - 60_000;
  const slowClaimPath = path.join(agyClaimsDir, slowClaimName);
  const slowClaimBody = JSON.parse(fs.readFileSync(slowClaimPath, "utf8"));
  slowClaimBody.ts = oldTs;
  const backdatedPath = path.join(agyClaimsDir, `${String(oldTs).padStart(15, "0")}-${slowClaimName.split("-").slice(1).join("-")}`);
  fs.writeFileSync(backdatedPath, JSON.stringify(slowClaimBody));
  fs.unlinkSync(slowClaimPath);
  const slowRes = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "delayed-approval" } },
  }]);
  assert.equal(slowRes.replies[0]?.result?.isError, false);
  const slowReq = strictEngine.only("POST", "/mcp").at(-1);
  assert.equal(slowReq.anchors, undefined, "personal claim after 60s approval delay must still omit project anchors");

  // 4. Gemini N4: Cursor beforeMCPExecution twice without preToolUse writes 2 claims (no false self-dedupe)
  const curClaimsDir = path.join(curDataDir, "subagent-calls");
  fs.rmSync(curClaimsDir, { recursive: true, force: true });
  writeState(curDataDir, "cur-bmcp-only", { upload: true, destination: "personal", connKey: baseConnKey });
  await runHostScript("cursor", "tool-guard.js", {
    hook_event_name: "beforeMCPExecution", conversation_id: "cur-bmcp-only", cwd: workspace,
    tool_name: "mcp_everos_memory_search", tool_input: { query: "dup-bmcp" },
  }, { HOME: home, EVEROS_URL: strictEngine.url, EVEROS_KEY: KEY });
  await runHostScript("cursor", "tool-guard.js", {
    hook_event_name: "beforeMCPExecution", conversation_id: "cur-bmcp-only", cwd: workspace,
    tool_name: "mcp_everos_memory_search", tool_input: { query: "dup-bmcp" },
  }, { HOME: home, EVEROS_URL: strictEngine.url, EVEROS_KEY: KEY });
  assert.equal(fs.readdirSync(curClaimsDir).filter((f) => f.endsWith(".json")).length, 2, "two standalone beforeMCPExecution hooks must write 2 distinct claims");

  // 5. Codex B02: Same-user API key rotation preserves manual boundProject A on everos_push even when workspace belongs to project B
  const ocDataDir = path.join(home, ".everos2/plugins/opencode");
  const oldKey = "evk_old_key_for_alice_1234567890";
  const oldCfg = { url: strictEngine.url, key: oldKey, subject: "alice", profile: "default", dataDir: ocDataDir, memory: "all" };
  const rotatedCfg = { url: strictEngine.url, key: KEY, subject: "alice", profile: "default", dataDir: ocDataDir, memory: "all" };
  writeState(ocDataDir, "oc-rot-1", {
    upload: true, destination: "project", boundProject: { id: "proj-A", name: "ManualA" },
    engineSessionId: "oc-rot-1", connKey: connectionKey(oldCfg),
  });
  strictEngine.sessions.set("oc-rot-1", { project_id: "proj-A" });
  let rotatedSent = null;
  onMcpCall = (params) => { if (params.name === "push") rotatedSent = params.arguments; };
  const rotRes = await invokeSessionTool("push", { kind: "fact", content: "after key rotation" }, {
    config: rotatedCfg, cwd: workspace, hostSessionId: "oc-rot-1", primary: true,
  });
  onMcpCall = null;
  assert.equal(rotRes.ok, true, "same-user key rotation write must succeed");
  assert.equal(rotatedSent?.project_id, "proj-A", "rotated push must keep manual boundProject proj-A instead of falling back to workspace proj-B");
  assert.equal(rotatedSent?.session, "oc-rot-1", "rotated push must keep engine session id");

  // 6. Gemini B1: Codex mcp.js started in PLUGIN_ROOT with unresolved auto session MUST NOT open POST /sessions or pollute state with PLUGIN_ROOT anchors
  const cxDataDir = path.join(home, ".everos2/plugins/codex");
  writeState(cxDataDir, "cx-auto-unresolved", {
    upload: true, destination: "auto", prompts: { t1: "take task" }, connKey: baseConnKey,
  });
  const sessionsBeforeB1 = strictEngine.only("POST", "/api/v3/sessions").length;
  const cxPluginDir = path.join(pluginsRoot, "codex");
  const cxB1Res = await runBridge("codex", [{
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: {
      name: "board",
      arguments: { session: "cx-auto-unresolved" },
      _meta: { "x-codex-turn-metadata": { thread_id: "cx-auto-unresolved" } },
    },
  }], { cwd: cxPluginDir });
  assert.equal(cxB1Res.replies[0]?.result?.isError, true, "unresolved auto session 404 must NOT silently repair with PLUGIN_ROOT cwd");
  assert.equal(strictEngine.only("POST", "/api/v3/sessions").length, sessionsBeforeB1, "unresolved auto session must NOT call POST /api/v3/sessions");
  const afterB1State = readStateDetail(cxDataDir, "cx-auto-unresolved").state;
  assert.equal(afterB1State.initialProject, undefined, "unresolved auto session state must NOT be pinned to initialProject: null");
  assert.equal(afterB1State.recordingAnchors, undefined, "unresolved auto session state must NOT record PLUGIN_ROOT anchors");

  // 7. Gemini B2: /off -> /on (privacyGen 0 -> 1 -> 2) during 404 POST /sessions repair aborts WITHOUT replaying push on BOTH mcp.js AND invokeSessionTool
  const ccDataDir = path.join(home, ".everos2/plugins/claude-code");
  let pushAttempts = 0;
  const flipEngine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-A" },
    projectNames: { "proj-A": "ManualA" },
    mcpFn: (params, { sessions }) => {
      if (params.name === "push") pushAttempts += 1;
      const sid = params?.arguments?.session;
      if (sid && !sessions.has(sid)) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: "not_found", message: "Calling session not found. Refresh the session." }) }],
        };
      }
      return { isError: false, content: [{ type: "text", text: JSON.stringify({ ok: true, wrote: true }) }] };
    },
  });
  t.after(() => flipEngine.close());
  const flipConnKey = connectionKey({ url: flipEngine.url, key: KEY });
  writeState(ccDataDir, "cc-b2-race", {
    upload: true, privacyGen: 0, destination: "project",
    boundProject: { id: "proj-A", name: "ManualA" }, engineSessionId: "cc-b2-race", connKey: flipConnKey,
  });
  // Intercept POST /api/v3/sessions using a lightweight proxy or write on first mcp 404?
  // Note: startFakeEngine calls /api/v3/sessions synchronously; wrap HTTP server check by flipping state during the 404 push itself
  // isn't after preRepairOk — instead flip inside a small local HTTP proxy in front of flipEngine on POST /api/v3/sessions!
  const http = await import("node:http");
  let flipTargetDir = ccDataDir;
  let flipTargetSid = "cc-b2-race";
  let flipTargetKey = flipConnKey;
  let proxyOpenHits = 0;
  const proxy = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const bodyBuf = Buffer.concat(chunks);
      if (req.method === "POST" && req.url === "/api/v3/sessions") {
        proxyOpenHits += 1;
        // Simulate user running /everos:off (gen 1) then /everos:on (gen 2) while POST /sessions is in flight
        writeState(flipTargetDir, flipTargetSid, {
          upload: false, privacyGen: 1, destination: "project",
          boundProject: { id: "proj-A", name: "ManualA" }, engineSessionId: flipTargetSid, connKey: flipTargetKey,
        });
        writeState(flipTargetDir, flipTargetSid, {
          upload: true, privacyGen: 2, destination: "project",
          boundProject: { id: "proj-A", name: "ManualA" }, engineSessionId: flipTargetSid, connKey: flipTargetKey,
        });
      }
      const upstream = await fetch(`${flipEngine.url}${req.url}`, {
        method: req.method,
        headers: { "content-type": req.headers["content-type"] ?? "application/json", authorization: req.headers.authorization ?? "" },
        body: ["GET", "HEAD"].includes(req.method) ? undefined : bodyBuf,
      });
      const out = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(out);
    });
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => proxy.close(r)));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  const proxyConnKey = connectionKey({ url: proxyUrl, key: KEY });
  flipTargetKey = proxyConnKey;
  writeState(ccDataDir, "cc-b2-race", {
    upload: true, privacyGen: 0, destination: "project",
    boundProject: { id: "proj-A", name: "ManualA" }, engineSessionId: "cc-b2-race", connKey: proxyConnKey,
  });
  pushAttempts = 0;
  const b2BridgeRes = await runBridge("claude-code", [{
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "push", arguments: { kind: "fact", content: "race", project_id: "proj-A" }, _meta: { "claudecode/sessionId": "cc-b2-race" } },
  }], { env: { EVEROS_URL: proxyUrl, EVEROS_KEY: KEY } });
  assert.equal(proxyOpenHits, 1, "404 repair must have hit POST /api/v3/sessions");
  assert.equal(pushAttempts, 1, "mcp.js MUST NOT replay push after /off -> /on privacyGen jump during 404 repair");
  assert.equal(b2BridgeRes.replies[0]?.result?.isError, true);
  assert.match(b2BridgeRes.replies[0].result.content[0].text, /privacy settings changed/i);

  // Also verify invokeSessionTool native 404 repair aborts on /off -> /on during POST /sessions
  flipEngine.sessions.clear();
  flipTargetDir = ocDataDir;
  flipTargetSid = "oc-b2-race";
  const ocProxyCfg = { url: proxyUrl, key: KEY, subject: "alice", profile: "default", dataDir: ocDataDir, memory: "all" };
  flipTargetKey = connectionKey(ocProxyCfg);
  writeState(ocDataDir, "oc-b2-race", {
    upload: true, privacyGen: 0, destination: "project",
    boundProject: { id: "proj-A", name: "ManualA" }, engineSessionId: "oc-b2-race", connKey: flipTargetKey,
  });
  pushAttempts = 0;
  const b2NativeRes = await invokeSessionTool("push", { kind: "fact", content: "native race", project_id: "proj-A" }, {
    config: ocProxyCfg, cwd: workspace, hostSessionId: "oc-b2-race", primary: true,
  });
  assert.equal(pushAttempts, 1, "invokeSessionTool MUST NOT replay push after /off -> /on privacyGen jump during 404 repair");
  assert.equal(b2NativeRes.ok, false);
  assert.match(b2NativeRes.text, /privacy settings changed/i);

  // 8. Codex N01: Bridge write hitting forwardMcp EVEROS_CONNECTION_CHANGED gets verify-before-retrying hint
  const n01Home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-n01-"));
  t.after(() => fs.rmSync(n01Home, { recursive: true, force: true }));
  const n01CfgFile = path.join(n01Home, ".config/everos2/client.json");
  fs.mkdirSync(path.dirname(n01CfgFile), { recursive: true });
  fs.writeFileSync(n01CfgFile, JSON.stringify({
    default: "default", current: "default", url: strictEngine.url, key: KEY, subject: "alice",
    profiles: { default: { url: strictEngine.url, key: KEY, subject: "alice" } }, assistants: {},
  }));
  const n01DataDir = path.join(n01Home, ".everos2/plugins/claude-code");
  const n01ConnKey = connectionKey({ url: strictEngine.url, key: KEY, subject: "alice", profile: "default" });
  writeState(n01DataDir, "cc-n01", {
    upload: true, destination: "project", boundProject: { id: "proj-A", name: "ManualA" }, engineSessionId: "cc-n01", connKey: n01ConnKey,
  });
  strictEngine.sessions.set("cc-n01", { project_id: "proj-A" });
  delayNextMcp = true;
  const mcpInFlight = new Promise((r) => { onMcpDelayed = r; });
  const n01Promise = runBridge("claude-code", [{
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "push", arguments: { kind: "fact", content: "inflight-conn-change", project_id: "proj-A" }, _meta: { "claudecode/sessionId": "cc-n01" } },
  }], { env: { HOME: n01Home, EVEROS_URL: undefined, EVEROS_KEY: undefined } });
  await mcpInFlight;
  onMcpDelayed = null;
  // Mutate client.json while /mcp is in flight so forwardMcp's config.isCurrent() throws EVEROS_CONNECTION_CHANGED
  fs.writeFileSync(n01CfgFile, JSON.stringify({
    default: "other", current: "other", url: strictEngine.url, key: "evk_other_target_9999999999", subject: "bob",
    profiles: { other: { url: strictEngine.url, key: "evk_other_target_9999999999", subject: "bob" } }, assistants: {},
  }));
  releaseDelayedMcp?.();
  const n01Res = await n01Promise;
  assert.equal(n01Res.replies[0]?.result?.isError, true);
  assert.match(n01Res.replies[0].result.content[0].text, /verify whether it took effect before retrying/i);

  // 9. Codex N03: OpenCode & DSH first /on with legacy assistants/<host>/client.json succeeds without false migration cancel
  for (const host of ["opencode", "dsh"]) {
    const legHome = fs.mkdtempSync(path.join(os.tmpdir(), `everos-sub-leg-${host}-`));
    t.after(() => fs.rmSync(legHome, { recursive: true, force: true }));
    const legFile = path.join(legHome, ".config/everos2/assistants", host, "client.json");
    fs.mkdirSync(path.dirname(legFile), { recursive: true });
    fs.writeFileSync(legFile, JSON.stringify({ url: strictEngine.url, key: KEY, subject: "alice" }));
    const legDataDir = path.join(legHome, ".everos2/plugins", host);
    writeState(legDataDir, `${host}-leg-1`, { upload: false, paused: false, destination: "auto" });
    const prevH = process.env.HOME;
    const prevU = process.env.EVEROS_URL;
    const prevK = process.env.EVEROS_KEY;
    process.env.HOME = legHome;
    delete process.env.EVEROS_URL;
    delete process.env.EVEROS_KEY;
    try {
      if (host === "opencode") {
        const ocLeg = await EverosPlugin({
          directory: workspace,
          client: {
            session: {
              get: async ({ path: p }) => ({ data: { id: p.id, title: "Root" } }),
              messages: async () => ({ data: [] }),
            },
          },
        });
        let errText = "";
        try {
          await ocLeg["command.execute.before"]({ command: "everos:on", sessionID: "opencode-leg-1", arguments: "" });
        } catch (err) {
          errText = err.message;
        }
        assert.match(errText, /upload is on/i, "OpenCode legacy migration first /on must succeed");
        assert.equal(readStateDetail(legDataDir, "opencode-leg-1").state.upload, true);
      } else {
        const dshLegCmds = new Map();
        dshPlugin.apply({
          on: () => {},
          commands: { register: (def) => dshLegCmds.set(def.name, def) },
          sessionQuery: { readSession: (sid) => ({ session: { id: sid, header: { origin: "human", cwd: workspace } }, events: [] }) },
        });
        const onRes = await dshLegCmds.get("everos-on").handler({ agent: { sessionId: "dsh-leg-1", cwd: workspace }, rawInput: "" });
        assert.equal(onRes.kind, "success", `DSH legacy migration first /on must succeed, got: ${onRes.text}`);
        assert.equal(readStateDetail(legDataDir, "dsh-leg-1").state.upload, true);
      }
    } finally {
      process.env.HOME = prevH;
      process.env.EVEROS_URL = prevU;
      process.env.EVEROS_KEY = prevK;
    }
  }

  // 10. Codex N04 / Gemini N2: Missing session_id on flush/capture/session-start and non-publish artifact write ZERO client.json.approvals
  const emptyIdHome = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-noid-"));
  t.after(() => fs.rmSync(emptyIdHome, { recursive: true, force: true }));
  const emptyCfg = path.join(emptyIdHome, ".config/everos2/client.json");
  fs.mkdirSync(path.dirname(emptyCfg), { recursive: true });
  fs.writeFileSync(emptyCfg, JSON.stringify({
    default: "default", current: "default", url: strictEngine.url, key: KEY, subject: "alice",
    profiles: { default: { url: strictEngine.url, key: KEY, subject: "alice" } }, assistants: {},
  }));
  const runNoKeyHook = (host, script, stdinObj) => new Promise((resolve, reject) => {
    const childEnv = { ...process.env, HOME: emptyIdHome };
    delete childEnv.EVEROS_URL;
    delete childEnv.EVEROS_KEY;
    delete childEnv.PLUGIN_DATA;
    delete childEnv.CLAUDE_PLUGIN_DATA;
    const child = spawn(process.execPath, [path.join(pluginsRoot, host, "hooks/scripts", script)], {
      env: childEnv, stdio: ["pipe", "pipe", "pipe"],
    });
    child.on("error", reject);
    child.on("close", (code) => { assert.equal(code, 0); resolve(); });
    child.stdin.end(JSON.stringify(stdinObj));
  });
  await runNoKeyHook("claude-code", "flush.js", { hook_event_name: "SessionEnd", cwd: workspace });
  await runNoKeyHook("claude-code", "artifact.js", { session_id: "cc-art-1", cwd: workspace, tool_name: "Artifact", tool_input: { action: "read" } });
  await runNoKeyHook("cursor", "capture.js", { cwd: workspace });
  await runNoKeyHook("antigravity", "session-start.js", { cwd: workspace });
  const emptyApprovalsDir = `${emptyCfg}.approvals`;
  assert.equal(fs.existsSync(path.join(emptyApprovalsDir, "claude-code")), false);
  assert.equal(fs.existsSync(path.join(emptyApprovalsDir, "cursor")), false);
  assert.equal(fs.existsSync(path.join(emptyApprovalsDir, "antigravity")), false);

  // 11. Codex N05 / DeepSeek N3: OpenCode uncached wrote=true session.deleted 404 still seals + ends activity
  const ocUncached = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: async () => ({ error: { status: 404 } }),
      },
    },
  });
  writeState(ocDataDir, "ses-uncached-del", {
    upload: true, wrote: true, destination: "project", project: { id: "proj-A", name: "ManualA" },
    boundProject: { id: "proj-A", name: "ManualA" }, engineSessionId: "ses-uncached-del", connKey: baseConnKey,
  });
  const addsBeforeUncached = strictEngine.only("POST", "/api/v3/memories/add").length;
  await ocUncached.event({ event: { type: "session.deleted", properties: { sessionID: "ses-uncached-del" } } });
  const addsAfterUncached = strictEngine.only("POST", "/api/v3/memories/add");
  assert.ok(addsAfterUncached.length > addsBeforeUncached, "uncached primary wrote=true session.deleted 404 must still seal");
  assert.equal(addsAfterUncached.at(-1).body.end_of_session, true);

  // 12. DeepSeek N4: Codex scanSameDirByMetaId with corrupt candidate or >32 files sets unresolvedParents=true
  const cxMetaDir = path.join(home, "codex-meta-trunc");
  fs.mkdirSync(cxMetaDir, { recursive: true });
  const childRollout = path.join(cxMetaDir, "rollout-child.jsonl");
  fs.writeFileSync(childRollout, JSON.stringify({
    type: "session_meta",
    payload: { id: "cx-sub-trunc", source: { subagent: { thread_spawn: { parent_thread_id: "cx-missing-meta-parent" } } } },
  }) + "\n");
  fs.writeFileSync(path.join(cxMetaDir, "rollout-corrupt-peer.jsonl"), "{corrupt-json\n");
  const cxTruncDeny = await runHostScript("codex", "tool-guard.js", {
    session_id: "cx-sub-trunc", cwd: workspace, transcript_path: childRollout,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "secret" },
  }, { HOME: home, EVEROS_URL: strictEngine.url, EVEROS_KEY: KEY });
  assert.equal(cxTruncDeny?.hookSpecificOutput?.permissionDecision, "deny", "Codex scanSameDirByMetaId with corrupt sibling must fail closed on read");
  assert.match(cxTruncDeny.hookSpecificOutput.permissionDecisionReason, /parent session privacy/i);
});

test("Round 9 regression matrix: OpenCode trackCapture/deleted, single-session assign, expired tombstones, 18-id ancestors, rotate sync/personal, native 404, and read-only missing-id", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r9-"));
  const workspace = fs.realpathSync(home);
  const engine = await startFakeEngine({
    anchors: { [`path=${workspace}`]: "proj-B" },
    projects: [
      { id: "proj-A", name: "ManualA", access: "member" },
      { id: "proj-B", name: "WorkspaceB", access: "member" },
    ],
    projectNames: { "proj-A": "ManualA", "proj-B": "WorkspaceB" },
    mcpFn: async (params, { sessions }) => {
      const sid = params?.name === "memory_search" ? params?.arguments?.caller_session_id : params?.arguments?.session;
      if (sid && !sessions.has(sid)) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: "not_found", message: "Calling session not found. Refresh the session." }) }],
        };
      }
      return { isError: false, content: [{ type: "text", text: JSON.stringify({ ok: true, tool: params.name, args: params.arguments }) }] };
    },
  });
  isolateProcessEnv(t, home, engine);
  const baseConnKey = connectionKey({ url: engine.url, key: KEY });

  const runBridge = (host, messages, opts = {}) => new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: home, EVEROS_NO_BROWSER: "1", ...(opts.env ?? {}) };
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (v === undefined) delete env[k];
    }
    const child = spawn(process.execPath, [path.join(pluginsRoot, host, "mcp.js")], {
      cwd: opts.cwd ?? workspace,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      const replies = stdout.trim() ? stdout.trim().split("\n").map((l) => JSON.parse(l)) : [];
      resolve({ code, stderr, replies });
    });
    for (const msg of messages) child.stdin.write(`${JSON.stringify(msg)}\n`);
    child.stdin.end();
  });

  // 1. Codex B01 / DeepSeek N2: OpenCode session.idle failure when engine offline emits ZERO unhandledRejection
  const offlineUrl = await deadUrl();
  const unhandled = [];
  const onUnhandled = (err) => { unhandled.push(err); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const prevUrl = process.env.EVEROS_URL;
  process.env.EVEROS_URL = offlineUrl;
  try {
    const ocOffline = await EverosPlugin({
      directory: workspace,
      client: {
        session: {
          get: async ({ path: p }) => ({ data: { id: p.id, title: "Root" } }),
          messages: async () => ({
            data: [
              { info: { id: "u1", role: "user", time: { created: Date.now() } }, parts: [{ type: "text", text: "offline turn" }] },
              { info: { id: "a1", role: "assistant", time: { created: Date.now() } }, parts: [{ type: "text", text: "offline reply" }] },
            ],
          }),
        },
      },
    });
    await ocOffline["chat.message"]({ sessionID: "oc-offline-1", messageID: "u1" }, { parts: [{ type: "text", text: "offline turn" }] });
    await ocOffline.event({ event: { type: "session.idle", properties: { sessionID: "oc-offline-1" } } });
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    process.env.EVEROS_URL = prevUrl;
  }
  assert.equal(unhandled.length, 0, `OpenCode offline capture must emit zero unhandledRejection, got: ${unhandled}`);

  // 2. Codex N03 / DeepSeek N3: OpenCode session.deleted during delayed session.idle history prevents late append/reopen
  const ocDataDir = path.join(home, ".everos2/plugins/opencode");
  let releaseDelayedMsgs;
  let enteredMsgs;
  const msgsEnteredPromise = new Promise((r) => { enteredMsgs = r; });
  const ocRace = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id, title: "Root" } }),
        messages: async () => {
          enteredMsgs?.();
          await new Promise((r) => { releaseDelayedMsgs = r; });
          return {
            data: [
              { info: { id: "u1", role: "user", time: { created: Date.now() } }, parts: [{ type: "text", text: "late turn" }] },
              { info: { id: "a1", role: "assistant", time: { created: Date.now() } }, parts: [{ type: "text", text: "late reply" }] },
            ],
          };
        },
      },
    },
  });
  writeState(ocDataDir, "oc-del-race", {
    upload: true, wrote: true, destination: "project", project: { id: "proj-A", name: "ManualA" },
    boundProject: { id: "proj-A", name: "ManualA" }, engineSessionId: "oc-del-race", connKey: baseConnKey,
  });
  engine.sessions.set("oc-del-race", { id: "oc-del-race", subject_id: "alice", project_id: "proj-A", agent: "opencode", mode: "auto", closed_at: null, turns: [], task_id: null });
  const addsBeforeDelRace = engine.only("POST", "/api/v3/memories/add").length;
  const idlePromise = ocRace.event({ event: { type: "session.idle", properties: { sessionID: "oc-del-race" } } });
  await msgsEnteredPromise;
  const delPromise = ocRace.event({ event: { type: "session.deleted", properties: { sessionID: "oc-del-race" } } });
  await new Promise((r) => setTimeout(r, 20));
  releaseDelayedMsgs();
  await Promise.all([idlePromise, delPromise]);
  const delRaceAdds = engine.only("POST", "/api/v3/memories/add").slice(addsBeforeDelRace);
  assert.equal(delRaceAdds.length, 1, "only seal (no late append) must hit memories/add");
  assert.equal(delRaceAdds[0].body.end_of_session, true);
  assert.equal(delRaceAdds[0].body.messages.length, 0);
  assert.equal(readStateDetail(ocDataDir, "oc-del-race").state.wrote, false, "late idle during session.deleted must NOT reopen sealed session");

  // Tail A (Codex B01 / DeepSeek N1): OpenCode session.compacted overlapping session.deleted AND strict sequential deleted -> idle MUST NOT append or reopen
  let releaseCompMsgs;
  let enteredCompMsgs;
  const compEnteredPromise = new Promise((r) => { enteredCompMsgs = r; });
  let compHold = true;
  const ocCompDel = await EverosPlugin({
    directory: workspace,
    client: {
      session: {
        get: async ({ path: p }) => ({ data: { id: p.id, title: "Root" } }),
        messages: async () => {
          if (compHold) {
            compHold = false;
            enteredCompMsgs?.();
            await new Promise((r) => { releaseCompMsgs = r; });
          }
          return {
            data: [
              { info: { id: "cu1", role: "user", time: { created: Date.now() } }, parts: [{ type: "text", text: "turn before compact" }] },
              { info: { id: "ca1", role: "assistant", summary: true, time: { created: Date.now() } }, parts: [{ type: "text", text: "compacted summary" }] },
            ],
          };
        },
      },
    },
  });
  writeState(ocDataDir, "oc-comp-del", {
    upload: true, wrote: true, destination: "project", project: { id: "proj-A", name: "ManualA" },
    boundProject: { id: "proj-A", name: "ManualA" }, engineSessionId: "oc-comp-del", connKey: baseConnKey,
  });
  engine.sessions.set("oc-comp-del", { id: "oc-comp-del", subject_id: "alice", project_id: "proj-A", agent: "opencode", mode: "auto", closed_at: null, turns: [], task_id: null });
  const addsBeforeCompDel = engine.only("POST", "/api/v3/memories/add").length;
  const compP = ocCompDel.event({ event: { type: "session.compacted", properties: { sessionID: "oc-comp-del" } } });
  await compEnteredPromise;
  const delCompP = ocCompDel.event({ event: { type: "session.deleted", properties: { sessionID: "oc-comp-del" } } });
  await new Promise((r) => setTimeout(r, 20));
  releaseCompMsgs();
  await Promise.all([compP, delCompP]);
  // Strict sequential deleted -> late idle (even while SDK still returns session & messages)
  await ocCompDel.event({ event: { type: "session.idle", properties: { sessionID: "oc-comp-del" } } });
  const compDelAdds = engine.only("POST", "/api/v3/memories/add").slice(addsBeforeCompDel);
  assert.equal(compDelAdds.length, 1, "compacted+deleted and post-delete idle must send ONLY the single seal request");
  assert.equal(compDelAdds[0].body.end_of_session, true);
  assert.equal(compDelAdds[0].body.messages.length, 0);
  assert.equal(readStateDetail(ocDataDir, "oc-comp-del").state.wrote, false);

  // 3. Codex B02 / DeepSeek B1: Single-session metadata-free everos_session_project SUCCEEDS on all 4 hosts
  const assignDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r9-assign-")));
  t.after(() => fs.rmSync(assignDir, { recursive: true, force: true }));
  for (const host of ["cursor", "antigravity", "workbuddy", "qwenwork"]) {
    const hostDir = path.join(home, ".everos2/plugins", host);
    fs.rmSync(path.join(hostDir, "subagent-calls"), { recursive: true, force: true });
    const sid = `${host}-single-assign`;
    if (host === "cursor") {
      await runHostScript("cursor", "tool-guard.js", {
        hook_event_name: "preToolUse", conversation_id: sid, cwd: assignDir,
        tool_name: "mcp_everos_everos_session_project", tool_input: { project_id: "proj-A" },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    } else if (host === "antigravity") {
      await runHostScript("antigravity", "tool-guard.js", {
        conversationId: sid, cwd: assignDir,
        toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "everos_session_project", Arguments: { project_id: "proj-A" } } },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    } else {
      await runHostScript(host, "tool-guard.js", {
        session_id: sid, cwd: assignDir,
        tool_name: "mcp__everos__everos_session_project", tool_input: { project_id: "proj-A" },
      }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
    }
    const assignRes = await runBridge(host, [{
      jsonrpc: "2.0", id: 901, method: "tools/call",
      params: { name: "everos_session_project", arguments: { project_id: "proj-A" } },
    }], { cwd: assignDir });
    assert.equal(assignRes.replies[0]?.result?.isError, false, `${host} single-session everos_session_project must succeed: ${JSON.stringify(assignRes.replies[0])}`);
    assert.equal(readStateDetail(hostDir, sid).state?.boundProject?.id, "proj-A", `${host} single-session must bind proj-A`);
  }

  // 4. DeepSeek B2: Expired (>5min) and collided-expired (>5s) claims FAIL CLOSED (zero fallback to state/unknown.json primary), while fresh retry SUCCEEDS
  const agyDataDir = path.join(home, ".everos2/plugins/antigravity");
  const agyClaimsDir = path.join(agyDataDir, "subagent-calls");
  fs.rmSync(agyClaimsDir, { recursive: true, force: true });
  writeState(agyDataDir, "agy-pers-expired", { upload: true, destination: "personal", connKey: baseConnKey });
  await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-pers-expired", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "expired-delay" } } },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const [expName] = fs.readdirSync(agyClaimsDir).filter((f) => f.endsWith(".json"));
  const expPath = path.join(agyClaimsDir, expName);
  const expBody = JSON.parse(fs.readFileSync(expPath, "utf8"));
  const oldTs6m = Date.now() - 6 * 60 * 1000;
  expBody.ts = oldTs6m;
  fs.writeFileSync(path.join(agyClaimsDir, `${String(oldTs6m).padStart(15, "0")}-${expName.split("-").slice(1).join("-")}`), JSON.stringify(expBody));
  fs.unlinkSync(expPath);
  const mcpBeforeExpired = engine.only("POST", "/mcp").length;
  const expiredRes = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 902, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "expired-delay" } },
  }]);
  assert.equal(expiredRes.replies[0]?.result?.isError, true, "expired (>5min) claim must fail closed instead of falling back to state/unknown.json");
  assert.match(expiredRes.replies[0].result.content[0].text, /expired or conflicted/i);
  assert.equal(engine.only("POST", "/mcp").length, mcpBeforeExpired, "expired claim must send ZERO MCP requests");

  // Collided (>5s) delayed calls fail closed for BOTH peers, while fresh PreToolUse retry succeeds
  fs.rmSync(agyClaimsDir, { recursive: true, force: true });
  writeState(agyDataDir, "agy-col-pers", { upload: true, destination: "personal", connKey: baseConnKey });
  await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-col-sub", parentConversationId: "agy-col-pers", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "col-exp" } } },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-col-pers", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "col-exp" } } },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  // Trigger collision so collidedAt is stamped, then backdate collidedAt by 6s
  const colHit = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 903, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "col-exp" } },
  }]);
  assert.equal(colHit.replies[0]?.result?.isError, true);
  for (const fname of fs.readdirSync(agyClaimsDir).filter((f) => f.endsWith(".json"))) {
    const fpath = path.join(agyClaimsDir, fname);
    const body = JSON.parse(fs.readFileSync(fpath, "utf8"));
    body.collidedAt = Date.now() - 6_000;
    fs.writeFileSync(fpath, JSON.stringify(body));
  }
  const mcpBeforeColExp = engine.only("POST", "/mcp").length;
  const colExp1 = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 904, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "col-exp" } },
  }]);
  const colExp2 = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 905, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "col-exp" } },
  }]);
  assert.equal(colExp1.replies[0]?.result?.isError, true, "first collided-expired delayed call must fail closed");
  assert.equal(colExp2.replies[0]?.result?.isError, true, "second collided-expired delayed call must ALSO fail closed");
  assert.equal(engine.only("POST", "/mcp").length, mcpBeforeColExp, "collided-expired calls must send ZERO MCP requests");
  // Fresh retry via PreToolUse -> mcp.js succeeds cleanly
  await runHostScript("antigravity", "tool-guard.js", {
    conversationId: "agy-col-pers", cwd: workspace,
    toolCall: { name: "call_mcp_tool", args: { ServerName: "everos_everos", ToolName: "memory_search", Arguments: { query: "col-exp" } } },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const freshRetry = await runBridge("antigravity", [{
    jsonrpc: "2.0", id: 906, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "col-exp" } },
  }]);
  assert.equal(freshRetry.replies[0]?.result?.isError, false, "fresh PreToolUse retry after collision expiry must succeed");
  assert.equal(engine.only("POST", "/mcp").at(-1).anchors, undefined, "personal retry must still omit project anchors");

  // 5. Gemini N1: Claude Code shared session_id concurrent primary + subagent identical unscoped memory_search fails closed as ambiguous
  const ccDataDir = path.join(home, ".everos2/plugins/claude-code");
  fs.rmSync(path.join(ccDataDir, "subagent-calls"), { recursive: true, force: true });
  writeState(ccDataDir, "cc-shared-race", { upload: true, destination: "auto", connKey: baseConnKey });
  await runHostScript("claude-code", "tool-guard.js", {
    session_id: "cc-shared-race", agent_id: "sub-1", cwd: workspace,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "shared-cc" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  await runHostScript("claude-code", "tool-guard.js", {
    session_id: "cc-shared-race", cwd: workspace,
    tool_name: "mcp__everos__memory_search", tool_input: { query: "shared-cc" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const ccSharedRace = await runBridge("claude-code", [{
    jsonrpc: "2.0", id: 907, method: "tools/call",
    params: { name: "memory_search", arguments: { query: "shared-cc" }, _meta: { "claudecode/sessionId": "cc-shared-race" } },
  }]);
  assert.equal(ccSharedRace.replies[0]?.result?.isError, true, "shared-session primary+subagent concurrent identical search must reject as ambiguous");

  // 6. Gemini B1 / DeepSeek B3 / Codex N06: Depth-5 (10 ancestors) and depth-8 (17 ancestors) dual-alias chains preserve root /off in effectiveToolState without blocking tools, and enforce root targetPaused and /personal in BOTH effectiveToolState and toolPrivacySnapshot
  const qwDataDir = path.join(home, ".everos2/plugins/qwenwork");
  const deepAncestorsOff = [
    "direct-parent-extra",
    "l7-d", "l7-f", "l6-d", "l6-f", "l5-d", "l5-f", "l4-d", "l4-f",
    "l3-d", "l3-f", "l2-d", "l2-f", "l1-d", "l1-f", "root-d-off", "root-f-off",
  ];
  assert.equal(deepAncestorsOff.length, 17);
  writeState(qwDataDir, "root-f-off", { upload: false, paused: false, destination: "auto", connKey: baseConnKey });
  const deepEffOff = effectiveToolState(qwDataDir, "leaf-sub-8", { primary: false, parentSession: deepAncestorsOff, connection: baseConnKey });
  const deepSnapOff = toolPrivacySnapshot(qwDataDir, "leaf-sub-8", { primary: false, parentSession: deepAncestorsOff, connection: baseConnKey });
  assert.equal(deepEffOff.state.upload, false, "effectiveToolState must inherit root upload=false at 17th ancestor");
  assert.equal(deepSnapOff.length, 18, "toolPrivacySnapshot must include own + all 17 ancestors");
  assert.equal(deepSnapOff.at(-1).id, "root-f-off");
  const deepAuthOff = authorizeTool("memory_search", { query: "secret" }, "leaf-sub-8", { dataDir: qwDataDir, url: engine.url, key: KEY }, undefined, {
    primary: false, parentSession: deepAncestorsOff,
  });
  assert.equal(deepAuthOff.deny, undefined, "depth-8 dual-alias subagent must not be denied when root is only /off");

  writeState(qwDataDir, "root-f-off", { upload: true, targetPaused: true, destination: "auto", connKey: baseConnKey });
  const deepSnapTp = toolPrivacySnapshot(qwDataDir, "leaf-sub-8", { primary: false, parentSession: deepAncestorsOff, connection: baseConnKey });
  assert.equal(deepSnapTp.at(-1).targetPaused, true);
  const deepAuthTp = authorizeTool("memory_search", { query: "secret" }, "leaf-sub-8", { dataDir: qwDataDir, url: engine.url, key: KEY }, undefined, {
    primary: false, parentSession: deepAncestorsOff,
  });
  assert.ok(deepAuthTp.deny, "depth-8 dual-alias subagent must be denied when root is targetPaused");

  const deepAncestorsPers = [
    "p4-d", "p4-f", "p3-d", "p3-f", "p2-d", "p2-f", "p1-d", "p1-f", "root-d-pers", "root-f-pers",
  ];
  writeState(qwDataDir, "root-d-pers", { upload: true, destination: "personal", connKey: baseConnKey });
  const deepAuthPers = authorizeTool("board", {}, "leaf-sub-5", { dataDir: qwDataDir, url: engine.url, key: KEY }, undefined, {
    primary: false, parentSession: deepAncestorsPers,
  });
  assert.ok(deepAuthPers.deny, "depth-5 dual-alias subagent must inherit root personal mode and deny board");

  // 7. DeepSeek B4 / Codex N01: Same-identity key rotation preserves boundProject/engineSessionId on /everos:sync AND refuses /everos:personal on non-base project-bound engineSessionId
  const rotHome = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r9-rot-"));
  t.after(() => fs.rmSync(rotHome, { recursive: true, force: true }));
  const rotCfgFile = path.join(rotHome, ".config/everos2/client.json");
  fs.mkdirSync(path.dirname(rotCfgFile), { recursive: true });
  fs.writeFileSync(rotCfgFile, JSON.stringify({
    default: "default", current: "default", url: engine.url, key: KEY, subject: "alice",
    profiles: { default: { url: engine.url, key: KEY, subject: "alice" } }, assistants: {},
  }));
  const rotOcDataDir = path.join(rotHome, ".everos2/plugins/opencode");
  const oldRotKey = "evk_old_rot_key_alice_1234567890";
  const oldRotCfg = { url: engine.url, key: oldRotKey, subject: "alice", profile: "default", dataDir: rotOcDataDir, memory: "all" };
  const newRotCfg = { url: engine.url, key: KEY, subject: "alice", profile: "default", dataDir: rotOcDataDir, memory: "all" };
  writeState(rotOcDataDir, "oc-rot-sync", {
    upload: true, destination: "project", boundProject: { id: "proj-A", name: "ManualA" },
    project: { id: "proj-A", name: "ManualA" }, engineSessionId: "oc-rot-sync-r2", wrote: true,
    connKey: connectionKey(oldRotCfg),
  });
  engine.sessions.set("oc-rot-sync-r2", { id: "oc-rot-sync-r2", subject_id: "alice", project_id: "proj-A", agent: "opencode", mode: "auto", closed_at: null, turns: [], task_id: null });
  writeState(rotOcDataDir, "oc-rot-sync-base", {
    upload: true, destination: "project", boundProject: { id: "proj-A", name: "ManualA" },
    project: { id: "proj-A", name: "ManualA" }, engineSessionId: "oc-rot-sync-base", wrote: true,
    connKey: connectionKey(oldRotCfg),
    turnAuth: { u1: { privacyGen: 0, connKey: connectionKey(oldRotCfg) } },
  });
  engine.sessions.set("oc-rot-sync-base", { id: "oc-rot-sync-base", subject_id: "alice", project_id: "proj-A", agent: "opencode", mode: "auto", closed_at: null, turns: [], task_id: null });
  const prevHomeRot = process.env.HOME;
  const prevUrlRot = process.env.EVEROS_URL;
  const prevKeyRot = process.env.EVEROS_KEY;
  process.env.HOME = rotHome;
  delete process.env.EVEROS_URL;
  delete process.env.EVEROS_KEY;
  try {
    const ocRot = await EverosPlugin({
      directory: workspace,
      client: {
        session: {
          get: async ({ path: p }) => ({ data: { id: p.id, title: "Root" } }),
          messages: async () => ({
            data: [
              { info: { id: "u1", role: "user", time: { created: Date.now() } }, parts: [{ type: "text", text: "hello" }] },
              { info: { id: "a1", role: "assistant", time: { created: Date.now() } }, parts: [{ type: "text", text: "world" }] },
            ],
          }),
        },
      },
    });
    // First: /everos:personal must probe non-base engineSessionId ("oc-rot-sync-r2") and refuse switching in place
    let persErr = "";
    try {
      await ocRot["command.execute.before"]({ command: "everos:personal", sessionID: "oc-rot-sync", arguments: "" });
    } catch (err) {
      persErr = err.message;
    }
    assert.match(persErr, /already bound to project proj-A/i, "rotated /everos:personal must probe non-base engineSessionId and refuse");
    // Second: /everos:sync on rotated base-id session preserves boundProject proj-A (NOT workspace proj-B) and uploads 2 messages
    const addsBeforeRotSync = engine.only("POST", "/api/v3/memories/add").length;
    let syncMsg = "";
    try {
      await ocRot["command.execute.before"]({ command: "everos:sync", sessionID: "oc-rot-sync-base", arguments: "" });
    } catch (err) {
      syncMsg = err.message;
    }
    assert.match(syncMsg, /synced 2 of 2 local messages to project ManualA/i, `rotated /everos:sync must report synced messages to ManualA, got: ${syncMsg}`);
    const rotSyncAdds = engine.only("POST", "/api/v3/memories/add").slice(addsBeforeRotSync);
    assert.equal(rotSyncAdds.length, 1);
    assert.equal(rotSyncAdds[0].body.session_id, "oc-rot-sync-base");
    assert.equal(rotSyncAdds[0].body.messages.length, 2);
    assert.equal(engine.sessions.get("oc-rot-sync-base").project_id, "proj-A");
    assert.equal(readStateDetail(rotOcDataDir, "oc-rot-sync-base").state.boundProject?.id, "proj-A", "rotated /everos:sync must preserve boundProject proj-A");
  } finally {
    process.env.HOME = prevHomeRot;
    process.env.EVEROS_URL = prevUrlRot;
    process.env.EVEROS_KEY = prevKeyRot;
  }

  // 8. Codex N02 / Gemini N2: Native invokeSessionTool 404 on unresolved auto session does NOT open POST /sessions or pin initialProject=null
  const noProjDir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r9-noproj-"));
  t.after(() => fs.rmSync(noProjDir, { recursive: true, force: true }));
  writeState(rotOcDataDir, "oc-unresolved-auto", { upload: true, destination: "auto", connKey: connectionKey(newRotCfg) });
  const sessionsBeforeN02 = engine.only("POST", "/api/v3/sessions").length;
  const n02Res = await invokeSessionTool("board", { session: "oc-unresolved-auto" }, {
    config: newRotCfg, cwd: noProjDir, hostSessionId: "oc-unresolved-auto", primary: true,
  });
  assert.equal(n02Res.ok, false);
  assert.equal(engine.only("POST", "/api/v3/sessions").length, sessionsBeforeN02, "native 404 on unresolved auto session must NOT open POST /sessions");
  assert.equal(readStateDetail(rotOcDataDir, "oc-unresolved-auto").state.initialProject, undefined, "native 404 on unresolved auto session must NOT pin initialProject");

  // 9. Codex N04: Cursor preToolUse + beforeMCPExecution separated by 60s dedupe to 1 claim
  const curDataDir = path.join(home, ".everos2/plugins/cursor");
  const curClaimsDir = path.join(curDataDir, "subagent-calls");
  fs.rmSync(curClaimsDir, { recursive: true, force: true });
  writeState(curDataDir, "cur-60s", { upload: true, destination: "personal", connKey: baseConnKey });
  await runHostScript("cursor", "tool-guard.js", {
    hook_event_name: "preToolUse", conversation_id: "cur-60s", cwd: workspace,
    tool_name: "mcp_everos_memory_search", tool_input: { query: "slow-double" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  const [curPreFile] = fs.readdirSync(curClaimsDir).filter((f) => f.endsWith(".json"));
  const curPrePath = path.join(curClaimsDir, curPreFile);
  const curPreBody = JSON.parse(fs.readFileSync(curPrePath, "utf8"));
  const ts60 = Date.now() - 60_000;
  curPreBody.ts = ts60;
  fs.writeFileSync(path.join(curClaimsDir, `${String(ts60).padStart(15, "0")}-${curPreFile.split("-").slice(1).join("-")}`), JSON.stringify(curPreBody));
  fs.unlinkSync(curPrePath);
  await runHostScript("cursor", "tool-guard.js", {
    hook_event_name: "beforeMCPExecution", conversation_id: "cur-60s", cwd: workspace,
    tool_name: "mcp_everos_memory_search", tool_input: { query: "slow-double" },
  }, { HOME: home, EVEROS_URL: engine.url, EVEROS_KEY: KEY });
  assert.equal(fs.readdirSync(curClaimsDir).filter((f) => f.endsWith(".json")).length, 1, "Cursor beforeMCPExecution 60s after preToolUse must dedupe to 1 claim");

  // 10. Codex N05 / DeepSeek N1 / Gemini N5 #3: Missing session_id across ALL hook entries + Pi /status & /off write ZERO approvals and ZERO state/unknown.json
  const roHome = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-r9-ro-"));
  t.after(() => fs.rmSync(roHome, { recursive: true, force: true }));
  const roCfg = path.join(roHome, ".config/everos2/client.json");
  fs.mkdirSync(path.dirname(roCfg), { recursive: true });
  fs.writeFileSync(roCfg, JSON.stringify({
    default: "default", current: "default", url: engine.url, key: KEY, subject: "alice",
    profiles: { default: { url: engine.url, key: KEY, subject: "alice" } }, assistants: {},
  }));
  const runRoHook = (host, script, stdinObj) => new Promise((resolve, reject) => {
    const childEnv = { ...process.env, HOME: roHome };
    delete childEnv.EVEROS_URL;
    delete childEnv.EVEROS_KEY;
    delete childEnv.PLUGIN_DATA;
    delete childEnv.CLAUDE_PLUGIN_DATA;
    const child = spawn(process.execPath, [path.join(pluginsRoot, host, "hooks/scripts", script)], {
      env: childEnv, stdio: ["pipe", "pipe", "pipe"],
    });
    child.on("error", reject);
    child.on("close", (code) => { assert.equal(code, 0, `${host}/${script}`); resolve(); });
    child.stdin.end(JSON.stringify(stdinObj));
  });
  const pubPage = path.join(roHome, "pub.html");
  fs.writeFileSync(pubPage, "<html><title>Pub</title></html>");
  await runRoHook("claude-code", "session-start.js", { cwd: workspace });
  await runRoHook("claude-code", "capture.js", { cwd: workspace });
  await runRoHook("claude-code", "recall.js", { cwd: workspace, prompt: "hello without id" });
  await runRoHook("claude-code", "artifact.js", { cwd: workspace, tool_name: "Artifact", tool_input: { action: "publish", file_path: pubPage }, tool_response: "https://claude.ai/artifact/noid" });
  await runRoHook("codex", "session-start.js", { cwd: workspace });
  await runRoHook("codex", "recall.js", { cwd: workspace, prompt: "hello without id" });
  await runRoHook("cursor", "recall.js", { cwd: workspace, prompt: "hello without id" });
  await runRoHook("antigravity", "recall.js", { cwd: workspace, prompt: "hello without id" });
  await runRoHook("workbuddy", "recall.js", { cwd: workspace, prompt: "hello without id" });
  // Pi before_agent_start with /everos:status and /everos:off
  const prevHomePi = process.env.HOME;
  const prevUrlPi = process.env.EVEROS_URL;
  const prevKeyPi = process.env.EVEROS_KEY;
  process.env.HOME = roHome;
  delete process.env.EVEROS_URL;
  delete process.env.EVEROS_KEY;
  try {
    const piHandlers = new Map();
    everosPiExtension({
      on: (ev, fn) => piHandlers.set(ev, fn),
      registerCommand: () => {},
      registerTool: () => {},
    });
    const piCtx = { cwd: workspace, sessionManager: { isPersisted: () => true, getSessionId: () => "pi-ro-1" } };
    await piHandlers.get("before_agent_start")({ prompt: "/everos:status" }, piCtx);
    await piHandlers.get("before_agent_start")({ prompt: "/everos:off" }, piCtx);
  } finally {
    process.env.HOME = prevHomePi;
    process.env.EVEROS_URL = prevUrlPi;
    process.env.EVEROS_KEY = prevKeyPi;
  }
  const roApprovals = `${roCfg}.approvals`;
  for (const host of ["claude-code", "codex", "cursor", "antigravity", "workbuddy", "pi"]) {
    assert.equal(fs.existsSync(path.join(roApprovals, host)), false, `${host} must NOT create client.json.approvals/${host}`);
    assert.equal(fs.existsSync(path.join(roHome, ".everos2/plugins", host, "state/unknown.json")), false, `${host} must NOT create state/unknown.json`);
  }

  // 11. Tail B (Codex B02 / DeepSeek N2): Missing / "unknown" session_id on /everos:off, /everos:status, /everos:on across all 6 hook hosts refuses cleanly without touching real session, state/unknown.json, approvals, or engine
  const reqBeforeUnidCmd = engine.requests.length;
  for (const [host, payloadBase] of [
    ["claude-code", { cwd: workspace }],
    ["codex", { cwd: workspace }],
    ["cursor", { cwd: workspace }],
    ["antigravity", { cwd: workspace }],
    ["workbuddy", { cwd: workspace }],
    ["qwenwork", { session_id: "unknown", cwd: workspace }],
  ]) {
    const hDir = path.join(roHome, ".everos2/plugins", host);
    writeState(hDir, "main123", { upload: true, destination: "auto", connKey: baseConnKey });
    for (const cmdText of ["/everos:off", "/everos:status", "/everos:on"]) {
      const reply = await runHostScript(host, "recall.js", { ...payloadBase, prompt: cmdText }, {
        HOME: roHome, EVEROS_URL: undefined, EVEROS_KEY: undefined,
      });
      const msg = reply?.stopReason ?? reply?.user_message ?? reply?.systemMessage ?? JSON.stringify(reply);
      assert.match(String(msg), /could not identify this conversation/i, `${host} ${cmdText} without session_id must refuse clearly, got: ${msg}`);
    }
    assert.equal(readStateDetail(hDir, "main123").state.upload, true, `${host} real session main123 must remain upload=true`);
    assert.equal(fs.existsSync(path.join(hDir, "state/unknown.json")), false, `${host} missing-id commands must NOT create state/unknown.json`);
    assert.equal(fs.existsSync(path.join(roApprovals, host)), false, `${host} missing-id commands must NOT create approvals`);
  }
  assert.equal(engine.requests.length, reqBeforeUnidCmd, "missing-id commands must make ZERO engine requests");

  // 12. Gemini N1: forCurrentConnection rejects turnAuth entries lacking connKey under protectHistory
  const missingKeyRows = [
    { turnId: "legacy_t1", message: { role: "user", content: "old" } },
    { turnId: "t2", message: { role: "user", content: "new" } },
  ];
  const filteredRows = forCurrentConnection(
    missingKeyRows,
    {
      connKey: baseConnKey,
      protectHistory: true,
      turnAuth: { legacy_t1: { privacyGen: 0 }, t2: { privacyGen: 0, connKey: baseConnKey } },
    },
    baseConnKey,
  );
  assert.deepEqual(filteredRows.map((r) => r.turnId), ["t2"], "missing turn.connKey must NOT pass protectHistory filter");

  // 13. Codex N04: Bridge claim cap never exceeds 256 files on disk
  const capDir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-sub-cap-"));
  t.after(() => fs.rmSync(capDir, { recursive: true, force: true }));
  for (let i = 0; i < 257; i += 1) {
    recordSubagentBridgeCall(capDir, { session: `s-${i}`, primary: true, tool: "memory_search", args: { query: `q-${i}` } });
  }
  assert.equal(fs.readdirSync(path.join(capDir, "subagent-calls")).filter((f) => f.endsWith(".json")).length, 256, "bridge claim directory must stay strictly <= 256 files");

  // 14. Codex N03: DSH fallback agent/pre-step skips sessionNotice on first /everos-off (zero engine startup requests)
  const dshEventsFallback = new Map();
  dshPlugin.apply({
    on: (ev, fn) => dshEventsFallback.set(ev, fn),
    sessionQuery: { readSession: (sid) => ({ session: { id: sid, header: { origin: "human", cwd: workspace } }, events: [] }) },
  });
  const reqBeforeDshOff = engine.requests.length;
  const dshOffDec = await dshEventsFallback.get("agent/pre-step")(
    { agent: { sessionId: "dsh-first-off", cwd: workspace } },
    async () => ({ kind: "enter", messages: [{ role: "user", source: { kind: "human" }, content: "/everos:off" }] }),
  );
  assert.equal(engine.requests.length, reqBeforeDshOff, "DSH fallback first /everos:off must NOT fire sessionNotice engine requests");
  const injectedOff = JSON.stringify(dshOffDec);
  assert.match(injectedOff, /upload is off/i);
  assert.doesNotMatch(injectedOff, /upload is on/i);
});
