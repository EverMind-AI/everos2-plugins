import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { startFakeEngine, KEY, deadUrl } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";

const checkout = fs.realpathSync(tempDir());
const SCRIPT = "hooks/scripts/session-start.js";
const RECALL = "hooks/scripts/recall.js";
const start = { session_id: "s1", cwd: checkout, hook_event_name: "SessionStart", source: "startup" };

test("a working connection stays quiet on normal start, probes status, and opens nothing", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, json } = await runHookScript(SCRIPT, start, box.env);
    assert.equal(code, 0);
    assert.equal(json.systemMessage, undefined);
    assert.match(json.hookSpecificOutput.additionalContext, /without labels, icons/);
    assert.match(json.hookSpecificOutput.additionalContext, /When Markdown is allowed, bold only the remembered fact/);
    assert.match(json.hookSpecificOutput.additionalContext, /EverOS once per task/);
    assert.match(json.hookSpecificOutput.additionalContext, /strict output formats/);
    assert.match(json.hookSpecificOutput.additionalContext, /Never mention an overridden memory/);
    // Only reads. The personal fallback preflight must carry hashes alone.
    const methods = engine.requests.map((r) => `${r.method} ${r.path}`).sort();
    assert.deepEqual(methods, ["GET /api/v3/me", "GET /api/v3/status", "POST /api/v3/me/recording-check"]);
    const [preflight] = engine.only("POST", "/api/v3/me/recording-check");
    assert.deepEqual(Object.keys(preflight.body), ["anchor_hashes"]);
    assert.equal(preflight.body.anchor_hashes.length, 1);
    assert.match(preflight.body.anchor_hashes[0], /^[0-9a-f]{64}$/);
    assert.equal(engine.sessions.size, 0);
  } finally { await engine.close(); }
});

test("feedback language respects plugin overrides, host locale, then system locale", async () => {
  const engine = await startFakeEngine();
  try {
    for (const [lang, override, locale, system, expected] of [
      ["auto", "", "zh-Hant-TW", "en_US.UTF-8", "zh"],
      ["auto", "", "en-GB", "zh_CN.UTF-8", "en"],
      ["auto", "", undefined, "zh_CN.UTF-8", "zh"],
      ["auto", "", undefined, "C.UTF-8", "en"],
      ["zh", "", "en-US", "en_US", "zh"],
      ["zh", "en", "zh-CN", "zh_CN", "en"],
    ]) {
      const box = sandbox({ url: engine.url, key: KEY, plugin: { lang } });
      const env = { ...box.env, LANG: system, EVEROS_PLUGIN_LANG: override };
      const { json } = await runHookScript(SCRIPT, { ...start, locale }, env);
      const text = json.hookSpecificOutput.additionalContext;
      assert.equal(text.includes("用户指定的回复语言"), expected === "zh");
      assert.equal(text.includes("requested reply language"), expected === "en");
      assert.doesNotMatch(text, /上次\*\*浅灰色/);
    }
  } finally { await engine.close(); }
});

test("a new user gets a plain connection prompt and the assistant gets the safe setup steps", async () => {
  const box = sandbox({ client: null });
  const { code, json } = await runHookScript(SCRIPT, start, box.env);
  assert.equal(code, 0);
  assert.equal(json.systemMessage, "EverOS is not connected. Ask your assistant to connect to EverOS.");
  const context = json.hookSpecificOutput.additionalContext;
  assert.match(context, /use everos_status first.*Never suggest the upload-on command for setup/);
  assert.match(context, /Sign in or register.*invitation or service address.*Never ask for an API key/);
  assert.ok(!context.includes(box.env.EVEROS_AUTH__CLIENT_CONFIG));
});

test("a refused key, an unreachable engine, a managing key or an identity mismatch each turn memory off", async () => {
  const engine = await startFakeEngine();
  const managing = await startFakeEngine({ subject: null });
  try {
    const cases = [
      [sandbox({ url: engine.url, key: "evk_wrong" }), /refused the key/],
      [sandbox({ url: await deadUrl(), key: KEY }), /unreachable/],
      [sandbox({ url: managing.url, key: KEY, subject: null }), /cannot identify you.*Use your own personal connection code/],
      [sandbox({ url: engine.url, key: KEY, subject: "other" }), /403 IDENTITY_MISMATCH/],
    ];
    for (const [box, pattern] of cases) {
      const { code, json } = await runHookScript(SCRIPT, start, box.env);
      assert.equal(code, 0);
      assert.match(json.systemMessage, pattern);
      assert.match(json.systemMessage, /memory is off/i);
      assert.doesNotMatch(json.systemMessage, /evk_/);
    }
  } finally { await engine.close(); await managing.close(); }
});

test("SessionStart's warning is the session's one warning, and recall then stays quiet", async () => {
  const box = sandbox({ url: await deadUrl(), key: KEY });
  const first = await runHookScript(SCRIPT, start, box.env);
  assert.match(first.json.systemMessage, /memory is off/);
  const recall = await runHookScript(RECALL, { session_id: "s1", prompt: "what did we decide about the lint step?", cwd: checkout }, box.env);
  assert.equal(recall.stdout, "");
});

test("a session in a project tells its agent how to work beside the team, with its session id", async () => {
  const engine = await startFakeEngine({ anchors: { ["path=" + checkout]: "desktop" }, projectNames: { desktop: "Desktop" } });
  engine.sessions.set("s1", { id: "s1", subject_id: "alice", project_id: "desktop", agent: "claude-code", mode: "auto", closed_at: null, turns: [], task_id: null });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, json } = await runHookScript(SCRIPT, start, box.env);
    assert.equal(code, 0);
    const context = json.hookSpecificOutput.additionalContext;
    assert.match(context, /^<everos_team_rules>/);
    assert.equal(context.split("without labels, icons").length, 2);
    assert.match(context, /current conversation and relevant Agent Memory/);
    assert.match(context, /preferences and prior facts use memory_search\(query=\.\.\., track="chat"\) without project_id/);
    assert.match(context, /Respect the user's explicit track and scope.*Only consult team memory for shared knowledge.*experiments/);
    assert.match(context, /Use project_id="desktop" for this session's team tools/);
    assert.match(context, /user's original question/);
    assert.match(context, /omit types unless a specific source is requested/);
    assert.match(context, /EverOS project "Desktop"/);
    assert.match(context, /task tool with \{action: "update", id, status: "in_progress", session: "s1"\}/);
    assert.ok(context.includes('board(section="tasks")'));
    assert.ok(context.includes('read(ref="task:<id>") before taking'));
    assert.match(context, /Never create a duplicate.*memory_search for attempts.*Git branch, status and log/);
    assert.match(context, /Do not take tasks for status questions/);
    assert.match(context, /project_id and session="s1" explicitly on EVERY task write/);
    assert.match(context, /handoff skill.*preview is read-only/);
    assert.match(context, /commit and push state.*assignee.*task:<id>/);
    assert.match(context, /research or a review that changes nothing is not, and gets no task/);
  } finally { await engine.close(); }
});

test("a session in no project is told no team rules", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { json } = await runHookScript(SCRIPT, start, box.env);
    assert.match(json.hookSpecificOutput.additionalContext, /import-history.*SKILL\.md/);
    assert.doesNotMatch(json.hookSpecificOutput.additionalContext, /everos_team_rules|everos_project_overview/);
  } finally { await engine.close(); }
});

test("agent_memory mode omits team rules and reports capabilities on explicit status", async () => {
  const engine = await startFakeEngine({
    anchors: { ["path=" + checkout]: "desktop" },
    projectNames: { desktop: "Desktop" },
    statusFn: () => ({
      strategies: ["chat.baseline"],
      strategies_not_ready: { "agent_memory.extract": ["systemone"], "agent_memory.recall": ["systemone"] },
      recall: "recall.default",
      tracks: { chat: "medium", work: "medium" },
      degraded: [],
    }),
  });
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory", lang: "zh" } });
  try {
    const missing = await runHookScript(SCRIPT, start, box.env);
    assert.equal(missing.code, 0);
    assert.equal(missing.json.systemMessage, undefined);
    assert.match(missing.json.hookSpecificOutput.additionalContext, /import-history.*SKILL\.md/);
    assert.doesNotMatch(missing.json.hookSpecificOutput.additionalContext, /everos_team_rules|everos_project_overview/, "no team rules in agent_memory mode");
    assert.match(missing.json.hookSpecificOutput.additionalContext, /最终回复.*EverOS/);
    assert.doesNotMatch(missing.json.hookSpecificOutput.additionalContext, /When Markdown is allowed/);
    const statusMissing = await runHookScript(RECALL, { session_id: "s1", prompt: "/everos:status", cwd: checkout }, box.env);
    assert.match(statusMissing.json.stopReason, /Desktop/);
    assert.match(statusMissing.json.stopReason, /memory=agent_memory, lang=zh/);
    assert.match(statusMissing.json.stopReason, /missing systemone/);
    assert.match(statusMissing.json.stopReason, /Warning: agent_memory\.recall is not ready/);

    engine.setStatus(() => ({
      strategies: ["chat.baseline", "recall.multiround"],
      strategies_not_ready: {},
      recall: "recall.multiround",
      tracks: { chat: "medium", work: "medium" },
      degraded: [],
    }));
    const statusMulti = await runHookScript(RECALL, { session_id: "s1", prompt: "/everos:status", cwd: checkout }, box.env);
    assert.match(statusMulti.json.stopReason, /track=work, tier=medium/);
    assert.match(statusMulti.json.stopReason, /agent_memory.recall is not ready/);

    engine.setStatus(() => ({ __httpStatus: 500, code: "internal", message: "boom" }));
    const statusFailed = await runHookScript(RECALL, { session_id: "s1", prompt: "/everos:status", cwd: checkout }, box.env);
    assert.equal(statusFailed.code, 0);
    assert.match(statusFailed.json.stopReason, /Desktop/);
    assert.match(statusFailed.json.stopReason, /engine capabilities unknown/);

    engine.setStatus(() => ({ legacy: true }));
    const legacy = await runHookScript(RECALL, { session_id: "s1", prompt: "/everos:status", cwd: checkout }, box.env);
    assert.match(legacy.json.stopReason, /engine capabilities unknown/);
  } finally { await engine.close(); }
});
