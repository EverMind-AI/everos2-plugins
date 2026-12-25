// Per-session hook enforcement: a personal session cannot use its sibling's project context.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { root, runHookScript, sandbox } from "./helpers/run-hook.js";
import { updateState } from "../hooks/scripts/lib/state.js";

const prefixes = ["mcp__everos__", "mcp__plugin_everos_everos__"];
const safeTools = ["memory_search", "raw_read", "memory_rule_set"];

function setup() {
  const box = sandbox({ client: null });
  updateState(box.dataDir, "personal", { destination: "personal", engineSessionId: "personal-r2", personalConfirmed: true });
  updateState(box.dataDir, "personal-unconfirmed", { destination: "personal", engineSessionId: "personal-unconfirmed-r2" });
  updateState(box.dataDir, "project", { destination: "auto" });
  const guard = async (session_id, name, args, prefix = prefixes[0]) => {
    const result = await runHookScript("hooks/scripts/tool-guard.js", {
      session_id, hook_event_name: "PreToolUse", tool_name: `${prefix}${name}`, tool_input: args,
    }, box.env);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    return result;
  };
  return { box, guard };
}

for (const prefix of prefixes) {
  test(`personal-safe tools pass through ${prefix} with project-free inputs`, async () => {
    const { guard } = setup();
    const cases = [
      ["memory_search", { query: "personal" }],
      ["memory_search", { query: "personal", project_id: null }],
      ["memory_search", { query: "personal", project_id: "", caller_session_id: "personal-r2" }],
      ["memory_search", { query: "personal", filters: { AND: [{ session_id: { eq: "personal-r2" } }, { timestamp: { gt: 123 } }] } }],
      ["raw_read", { session_id: "personal-r2" }],
      ["read", { ref: "session:personal-r2" }],
      ["read", { ref: "session:personal-r2", start: 1, end: 10, limit: 50 }],
      ["read", { ref: "session:personal-r2", session: "personal-r2" }],
      ["memory_rule_set", { scope_kind: "subject", text: "remember this" }],
      ["memory_rule_set", { text: "remember this" }],
      ["memory_rule", { action: "set", scope_kind: "subject", text: "remember this" }],
      ["memory_rule", { action: "set", text: "remember this" }],
    ];
    for (const [name, args] of cases) assert.equal((await guard("personal", name, args, prefix)).stdout, "", JSON.stringify([name, args]));
  });
}

test("by-id memory/rule/session access and rule listings are denied only for the personal sibling", async () => {
  const { guard } = setup();
  const denied = [
    ["memory_get", { id: "memory1" }],
    ["memory_rules", {}],
    ["memory_rule_revoke", { id: "rule1" }],
    ["raw_read", {}],
    ["raw_read", { session_id: "project" }],
    ["raw_read", { session_id: "personal" }],
    ["read", {}],
    ["read", { ref: "memory:memory1" }],
    ["read", { ref: "wiki:index.md" }],
    ["read", { ref: "session:project" }],
    ["read", { ref: "session:personal" }],
    ["read", { ref: "session:personal-r2", refs: ["chunk:c1"] }],
    ["read", { ref: "session:personal-r2", session: "project" }],
    ["read", { ref: "session:personal-r2", project_id: "P" }],
    ["memory_correct", { items: [{ memory_id: "memory1", text: "private correction", content: "replacement" }] }],
    ["memory_rule", { action: "list" }],
    ["memory_rule", { action: "revoke", rule_id: "rule1" }],
    ["memory_rule", { action: "set", rule_id: "rule1", text: "edit rule" }],
    ["memory_rule", { action: "set", scope_id: "project", text: "scope without kind" }],
    ["memory_rule", { action: "set", scope_kind: "session", scope_id: "project", text: "foreign session" }],
    ["memory_rule", { action: "set", scope_kind: "session", scope_id: "personal-r2", text: "1:1 session rule disallowed" }],
    ["memory_rule", { action: "set", project_id: "P", text: "project override" }],
    ["memory_rule_set", { rule_id: "rule1", text: "edit rule" }],
    ["memory_rule_set", { scope_id: "project", text: "scope without kind" }],
    ["memory_rule_set", { scope_kind: "session", scope_id: "personal-r2", text: "1:1 session rule disallowed" }],
  ];
  for (const prefix of prefixes) {
    for (const [name, args] of denied) {
      const [personal, project] = await Promise.all([
        guard("personal", name, args, prefix),
        guard("project", name, args, prefix),
      ]);
      assert.equal(personal.json?.hookSpecificOutput.permissionDecision, "deny", `${prefix}${name} ${JSON.stringify(args)}`);
      assert.match(personal.json.hookSpecificOutput.permissionDecisionReason, /personal mode/);
      assert.equal(project.stdout, "", `${prefix}${name}`);
    }
  }
});

test("all other schema tools and unknown tools are denied only for the personal sibling", async () => {
  const { guard } = setup();
  const schema = JSON.parse(fs.readFileSync(path.resolve(root, "../tests/fixtures/mcp_tools.json"), "utf8"));
  const names = [...new Set([...schema.tools.map((t) => t.name), "unknown_future_tool", "task_brief", "task_update", "task_deliver", "task_handoff", "task_create", "tasks", "cards", "current", "decide", "inbox", "navigation", "push", "resolve", "retract", "search", "source", "wiki_index", "wiki_read", "wiki_search", "session_open", "session_append"])]
    .filter((name) => !safeTools.includes(name));
  for (const name of names) {
    const [personal, project] = await Promise.all([
      guard("personal", name, { id: "known-project-id" }),
      guard("project", name, { id: "known-project-id" }),
    ]);
    assert.equal(personal.json?.hookSpecificOutput.permissionDecision, "deny", name);
    assert.match(personal.json.hookSpecificOutput.permissionDecisionReason, /personal mode/);
    assert.equal(project.stdout, "", name);
  }
});

test("personal memory searches reject project and foreign session context, including nested filters", async () => {
  const { guard } = setup();
  for (const args of [
    { project_id: "P" }, { project_id: "*" }, { project_id: ["P", "Q"] }, { project_id: [] }, { project_id: " " },
    { caller_session_id: "project" }, { caller_session_id: "personal" },
    { filters: { session_id: "project" } },
    { filters: { AND: [{ AND: [{ session_id: { eq: "project" } }] }] } },
    { filters: { OR: [{ session_id: { in: ["project"] } }] } },
  ]) {
    const personal = await guard("personal", "memory_search", { query: "private", ...args });
    assert.equal(personal.json?.hookSpecificOutput.permissionDecision, "deny", JSON.stringify(args));
    assert.equal((await guard("project", "memory_search", args)).stdout, "");
  }
});

test("project-scoped memory corrections are denied, and upload off preserves personal-safe tools while blocking team tools", async () => {
  const { box, guard } = setup();
  for (const args of [
    { project_id: "P" }, { scope_kind: "project", scope_id: "P" },
    { scope: "project" }, { scope: { kind: "project", id: "P" } },
    { scope_kind: "session", scope_id: "project" },
  ]) {
    assert.equal((await guard("personal", "memory_rule_set", args)).json?.hookSpecificOutput.permissionDecision, "deny");
    assert.equal((await guard("project", "memory_rule_set", args)).stdout, "");
  }
  updateState(box.dataDir, "personal", { upload: false });
  for (const [name, args] of [
    ["memory_search", { query: "personal" }],
    ["raw_read", { session_id: "personal-r2" }],
    ["read", { ref: "session:personal-r2" }],
    ["memory_rule_set", { scope_kind: "subject", text: "remember" }],
    ["memory_rule", { action: "set", scope_kind: "subject", text: "remember" }],
  ]) {
    const result = await guard("personal", name, args);
    assert.equal(result.stdout, "", `upload off must not block personal-safe ${name}`);
  }
  const teamDenied = await guard("personal", "board", {});
  assert.equal(teamDenied.json?.hookSpecificOutput.permissionDecision, "deny");
  assert.match(teamDenied.json.hookSpecificOutput.permissionDecisionReason, /personal mode/);
});

test("SessionStart of a personal session with upload off preserves the destination without team rules", async () => {
  const { box } = setup();
  updateState(box.dataDir, "personal", { upload: false, project: { id: "P", name: "Project" } });
  const result = await runHookScript("hooks/scripts/session-start.js", { session_id: "personal", source: "resume" }, box.env);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.match(result.json.systemMessage, /upload is off; destination: personal \(manually locked\)/);
  assert.equal(result.json.hookSpecificOutput, undefined);
});

test("unconfirmed personal session denies own-session references until engine confirms personal", async () => {
  const { guard } = setup();
  const own = "personal-unconfirmed-r2";
  // Session-free personal tools still work before engine confirmation
  assert.equal((await guard("personal-unconfirmed", "memory_search", { query: "personal" })).stdout, "");
  assert.equal((await guard("personal-unconfirmed", "memory_rule_set", { scope_kind: "subject", text: "remember" })).stdout, "");
  assert.equal((await guard("personal-unconfirmed", "memory_rule", { action: "set", scope_kind: "subject", text: "remember" })).stdout, "");
  // Own-session references are denied until personalConfirmed is true
  for (const [name, args] of [
    ["memory_search", { query: "personal", caller_session_id: own }],
    ["memory_search", { query: "personal", filters: { session_id: own } }],
    ["memory_search", { query: "personal", filters: { AND: [{ session_id: { eq: own } }] } }],
    ["raw_read", { session_id: own }],
    ["read", { ref: `session:${own}` }],
    ["memory_rule_set", { scope_kind: "session", scope_id: own, text: "remember" }],
    ["memory_rule", { action: "set", scope_kind: "session", scope_id: own, text: "remember" }],
    ["memory_rule_set", { scope_kind: "subject", scope_id: "other-subject", text: "remember" }],
    ["memory_rule", { action: "set", scope_kind: "subject", scope_id: "other-subject", text: "remember" }],
  ]) {
    const res = await guard("personal-unconfirmed", name, args);
    assert.equal(res.json?.hookSpecificOutput.permissionDecision, "deny", `${name} ${JSON.stringify(args)}`);
  }
});

test("team tools use their own confirmed session, even in a shared workspace", async () => {
  const { box, guard } = setup();
  for (const id of ["P", "Q", "P"]) {
    const sid = "session-" + id;
    updateState(box.dataDir, sid, { engineSessionId: sid, project: { id, name: id } });
    const call = await guard(sid, "memory_search", { query: "policy", project_id: "current" });
    assert.deepEqual(call.json?.hookSpecificOutput.updatedInput, { query: "policy", project_id: id, caller_session_id: sid });
    const board = await guard(sid, "board", {});
    assert.deepEqual(board.json?.hookSpecificOutput.updatedInput, { project_id: id, session: sid });
    assert.equal((await guard(sid, "memory_search", { query: "private" })).stdout, "");
    const write = await guard(sid, "wiki_create", { session: sid, topic: "Routing" });
    assert.equal(write.stdout, "");
    const wrong = await guard(sid, "wiki_create", { project_id: "wrong", topic: "Routing" });
    assert.equal(wrong.json?.hookSpecificOutput.permissionDecision, "deny");
    const conflict = await guard(sid, "push", { project_id: "other", content: "test" });
    assert.equal(conflict.json?.hookSpecificOutput.permissionDecision, "deny");
    assert.equal((await guard(sid, "read", { ref: `session:${sid}` })).stdout, "");
    assert.equal((await guard(sid, "read", { ref: "memory:m1" })).stdout, "");
    const taskWrong = await guard(sid, "task", { action: "update", id: "t1", status: "in_progress", project_id: "other" });
    assert.equal(taskWrong.json?.hookSpecificOutput.permissionDecision, "deny");
    const taskUnscoped = await guard(sid, "task", { action: "update", id: "t1", status: "in_progress" });
    assert.ok(
      taskUnscoped.json?.hookSpecificOutput.permissionDecision === "deny"
      || taskUnscoped.json?.hookSpecificOutput.updatedInput?.project_id === id,
    );
    assert.equal((await guard(sid, "task", { action: "update", id: "t1", status: "in_progress", project_id: id, session: sid })).stdout, "");
  }
});

test("manual binding wins even without an automatic project cache", async () => {
  const { box, guard } = setup();
  const sid = "locked";
  updateState(box.dataDir, sid, { destination: "project", boundProject: { id: "Q" }, engineSessionId: "locked-r2" });
  const result = await guard(sid, "read", { ref: "wiki:index.md" });
  assert.deepEqual(result.json?.hookSpecificOutput.updatedInput, { ref: "wiki:index.md", project_id: "Q", session: "locked-r2" });
  updateState(box.dataDir, sid, { project: { id: "P" } });
  const board = await guard(sid, "board", { project_id: "P" });
  assert.equal(board.stdout, "", "an explicitly requested read in P carries no Q session");
  const wrong = await guard(sid, "push", { project_id: "P" });
  assert.equal(wrong.json?.hookSpecificOutput.permissionDecision, "deny");
  const wrongSession = await guard(sid, "memory_search", { project_id: "current", caller_session_id: "locked", query: "plan" });
  assert.equal(wrongSession.json?.hookSpecificOutput.permissionDecision, "deny");
});
