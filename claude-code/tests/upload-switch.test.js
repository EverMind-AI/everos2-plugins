// The per-session switches (commands.js): upload off / on, status,
// and the five ways out that each check upload first.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { parseCommand } from "../hooks/scripts/lib/commands.js";
import { pruneState, readState, statePath, updateState } from "../hooks/scripts/lib/state.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transcript-basic.jsonl");
const ANCHOR = "git_remote=gitlab.com/team/booking";
const S = "s1";

function repo(remote = "git@gitlab.com:team/booking.git") {
  const dir = tempDir("everos2-repo-");
  execFileSync("git", ["init", "-q", dir]);
  if (remote) execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
  return fs.realpathSync(dir);
}
/** The fixture's turn (prompt-A, five messages), then one more user/assistant turn per id given. */
function transcript(dir, ...more) {
  const file = path.join(dir, `t-${more.join("-") || "A"}.jsonl`);
  const lines = more.flatMap((id, i) => [
    JSON.stringify({ type: "user", uuid: `u-${id}`, isSidechain: false, promptId: id, promptSource: "typed", timestamp: `2026-09-10T11:0${i}:00.000Z`, message: { role: "user", content: `turn ${id}` } }),
    JSON.stringify({ type: "assistant", uuid: `a-${id}`, isSidechain: false, requestId: `req-${id}`, timestamp: `2026-09-10T11:0${i}:01.000Z`, message: { role: "assistant", content: [{ type: "text", text: `answer ${id}` }] } }),
  ]);
  fs.writeFileSync(file, [fs.readFileSync(FIXTURE, "utf8").trimEnd(), ...lines].join("\n"));
  return file;
}
const run = (script, stdin, box) => runHookScript(`hooks/scripts/${script}.js`, stdin, box.env);
const ask = (prompt, cwd = "/w") => ({ session_id: S, prompt, cwd, hook_event_name: "UserPromptSubmit" });
const stop = (cwd, file = FIXTURE, promptId = "prompt-A") => ({ session_id: S, prompt_id: promptId, transcript_path: file, cwd, hook_event_name: "Stop" });
const end = (event) => ({ session_id: S, cwd: "/w", hook_event_name: event, reason: "other" });
const start = (cwd) => ({ session_id: S, cwd, hook_event_name: "SessionStart", source: "startup" });
const calls = (engine) => engine.requests.map((r) => `${r.method} ${r.path}`);

test("the three commands, as each host hands them over, and nothing else", () => {
  const as = {
    "/everos:off": "off", "$everos:off": "off", "everos off": "off", "  /everos:on ": "on", "EverOS Status": "status",
    "$everos:off please": "off", "/everos:status now?": "status",
    "[$everos:off](/Users/alice/.codex/plugins/cache/everos2/everos/2.0.0/skills/off/SKILL.md)": "off",
    "[$everos:off?label=Everos%3A+Off&icon=cube](/Users/alice/.codex/plugins/cache/everos2/everos/2.0.0/skills/off/SKILL.md)": "off",
    "[$everos:off](/Users/alice \\(work\\)/skills/off/SKILL.md) please": "off",
    "[$everos:on](C:\\\\Users\\\\alice\\\\skills\\\\on\\\\SKILL.md)": "on",
    "[$everos:status](file:///Users/alice/skills/status/SKILL.md)": "status",
    "[$everos:personal](/Users/alice/skills/personal/SKILL.md)": "personal",
  };
  for (const [typed, name] of Object.entries(as)) assert.deepEqual(parseCommand(typed), { name }, typed);
  for (const other of [
    "/everos:no-project", "$everos:no-project", "everos no-project", "everos no project", "/everos:offline", "/everos:no project",
    "please everos off", "everos off now", "off", "/clear", "$other:off", "",
    "[$everos:project-memory](/Users/alice/skills/project-memory/SKILL.md)",
    "[$everos:offline](/Users/alice/skills/offline/SKILL.md)",
    "[$everos:no-project](/Users/alice/skills/no-project/SKILL.md)",
    "[$other:off](/Users/alice/skills/off/SKILL.md)",
    "[$everos:off]()",
    "[$everos:off](/Users/alice/skills/off/SKILL.md)extra",
    "please [$everos:off](/Users/alice/skills/off/SKILL.md)",
  ]) {
    assert.equal(parseCommand(other), null, other);
  }
});

test("a command is answered by the hook and goes no further; status refreshes /status when on and sends nothing when off", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const status = await run("recall", ask("/everos:status"), box);
    assert.equal(status.code, 0);
    // continue:false - the host shows stopReason and calls no model
    assert.deepEqual(Object.keys(status.json).sort(), ["continue", "stopReason"]);
    assert.equal(status.json.continue, false);
    assert.match(status.json.stopReason, /^EverOS: connected/);
    assert.match(status.json.stopReason, /No team projects joined yet\./);
    assert.match(status.json.stopReason, /Personal memory outside projects is on\./);
    assert.match(status.json.stopReason, /Local upload is on\. \/everos:off stops uploading\./);
    assert.doesNotMatch(status.json.stopReason, /memory=all|evk_/);
    const off = await run("recall", ask("everos off"), box);
    assert.equal(off.json.stopReason, "EverOS: upload is off for this session. Automatic recall and saving are paused; explicit memory tools remain available within session scope. What it sent before stays. /everos:on turns it back on.");
    assert.equal(readState(box.dataDir, S).upload, false);

    const beforeOffStatus = engine.requests.length;
    const offStatus = await run("recall", ask("/everos:status"), box);
    assert.match(offStatus.json.stopReason, /Automatic recall and saving are off; explicit memory tools remain available/);
    assert.doesNotMatch(offStatus.json.stopReason, /engine:/, "off status reports local config only");
    assert.equal(engine.requests.length, beforeOffStatus, "status while off sends no request");

    const on = await run("recall", ask("/everos:on"), box);
    assert.match(on.json.stopReason, /upload is on again for this session, from your next message, in the same session/);
    assert.equal(readState(box.dataDir, S).upload, true);
    assert.equal(engine.requests.length, beforeOffStatus, "on sends no request");
  } finally { await engine.close(); }
});

test("upload off ends what was saved at once, so it is extracted; what was saved stays", async () => {
  const engine = await startFakeEngine({ anchors: { [ANCHOR]: "P" } });
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = repo();
  try {
    await run("capture", stop(cwd), box);
    const off = await run("recall", ask("/everos:off", cwd), box);
    assert.match(off.json.stopReason, /What it sent before stays, and is extracted now\./);
    const seals = engine.only("POST", "/api/v3/memories/add").filter((r) => r.body.end_of_session);
    assert.deepEqual(seals.map((r) => r.body), [{ session_id: S, project_id: "P", messages: [], end_of_session: true }]);
    assert.ok(engine.sessions.get(S).closed_at, "ended: its extraction is queued");
    assert.equal(engine.sessions.get(S).turns.length, 5);
    assert.equal(readState(box.dataDir, S).wrote, false);
  } finally { await engine.close(); }
});

// Each way out, with upload off and something saved before: not one request.
const PATHS = {
  "recall (UserPromptSubmit)": (cwd) => ["recall", ask("what did we decide about the retry policy here?", cwd)],
  "capture (Stop)": (cwd) => ["capture", stop(cwd)],
  "the seal (SessionEnd)": () => ["flush", end("SessionEnd")],
  "the seal (PreCompact)": () => ["flush", end("PreCompact")],
  "an artifact (PostToolUse)": (cwd) => {
    fs.writeFileSync(path.join(cwd, "plan.html"), "<title>Plan</title>");
    return ["artifact", { session_id: S, cwd, hook_event_name: "PostToolUse", tool_name: "Artifact", tool_input: { file_path: "plan.html" }, tool_response: "Published https://claude.ai/code/artifact/abc123" }];
  },
};
for (const [way, make] of Object.entries(PATHS)) {
  test(`upload off: ${way} sends nothing`, async () => {
    const engine = await startFakeEngine({ anchors: { [ANCHOR]: "P" } });
    const box = sandbox({ url: engine.url, key: KEY });
    const cwd = repo();
    try {
      await run("capture", stop(cwd), box);
      updateState(box.dataDir, S, { upload: false, wrote: true }); // and something left to end
      const before = engine.requests.length;
      const [script, stdin] = make(cwd);
      const { code, stdout, json } = await run(script, stdin, box);
      assert.equal(code, 0);
      if (script === "recall") {
        assert.match(
          json?.hookSpecificOutput?.additionalContext ?? "",
          /EverOS automatic memory is off for this conversation\. Do not call EverOS tools unless the user explicitly asks\./,
        );
      } else {
        assert.equal(stdout, "");
      }
      assert.deepEqual(calls(engine).slice(before), []);
    } finally { await engine.close(); }
  });
}

test("upload off: explicit memory tool calls remain allowed; scope boundaries still enforce denial", async () => {
  const box = sandbox({ client: null });
  const call = { session_id: S, hook_event_name: "PreToolUse", tool_name: "mcp__plugin_everos_everos__memory_search", tool_input: { query: "x" } };
  const allowed = await run("tool-guard", call, box);
  assert.equal(allowed.code, 0);
  assert.equal(allowed.stdout, "");
  updateState(box.dataDir, S, { upload: false });
  const offAllowed = await run("tool-guard", call, box);
  assert.equal(offAllowed.code, 0);
  assert.equal(offAllowed.stdout, "");
  updateState(box.dataDir, S, { upload: false, destination: "personal" });
  const personalDenied = await run("tool-guard", {
    ...call,
    tool_name: "mcp__plugin_everos_everos__board",
    tool_input: {},
  }, box);
  assert.equal(personalDenied.json?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(personalDenied.json?.hookSpecificOutput?.permissionDecisionReason ?? "", /personal mode/);
});

test("upload on again: the next turn goes into the same session, which reopens; the turns said while off are never sent", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = repo(null);
  const file = transcript(box.home, "B");
  try {
    await run("capture", stop(cwd, file), box);
    await run("recall", ask("/everos:off", cwd), box);
    await run("capture", stop(cwd, file, "B"), box);
    await run("recall", ask("/everos:on", cwd), box);
    // Append turn C after /on (as the host writes it in real sessions) and verify
    // a late Stop for off-period turn B still cannot sneak through.
    fs.appendFileSync(file, `\n${[
      JSON.stringify({ type: "user", uuid: "u-C", isSidechain: false, promptId: "C", promptSource: "typed", timestamp: "2026-09-10T11:02:00.000Z", message: { role: "user", content: "turn C" } }),
      JSON.stringify({ type: "assistant", uuid: "a-C", isSidechain: false, requestId: "req-C", timestamp: "2026-09-10T11:02:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "answer C" }] } }),
    ].join("\n")}`);
    await run("capture", stop(cwd, file, "B"), box);
    await run("capture", stop(cwd, file, "C"), box);
    assert.deepEqual([...engine.sessions.keys()], [S]);
    const held = engine.sessions.get(S);
    assert.equal(held.closed_at, null, "reopened by the turn after on");
    const ids = held.turns.map((t) => t.message_id);
    assert.deepEqual(ids.slice(-2), ["user:u-C", "assistant:a-C"]);
    assert.equal(ids.length, 7);
    assert.ok(!ids.some((id) => id.endsWith("-B")), "nothing of turn B");
  } finally { await engine.close(); }
});

test("SessionStart reports location conflicts and only routes unambiguous projects", async () => {
  const other = repo("https://gitlab.com/team/other.git");
  const engine = await startFakeEngine({
    anchors: { [ANCHOR]: "P", "git_remote=gitlab.com/team/other": "Q", [`path=${other}`]: "R" },
    projectNames: { P: "Booking", Q: "Other", R: "Checkout" },
  });
  try {
    for (const [cwd, project, name] of [[repo(), "P", "Booking"], [other, undefined, undefined]]) {
      const box = sandbox({ url: engine.url, key: KEY });
      const { json } = await run("session-start", start(cwd), box);
      if (!project) {
        assert.match(json.systemMessage, /links conflict/);
        assert.doesNotMatch(json.hookSpecificOutput?.additionalContext ?? "", /EverOS project "/);
        await run("capture", stop(cwd), box);
        assert.equal(engine.sessions.size, 0);
        continue;
      }
      assert.equal(json.systemMessage, undefined);
      assert.match(json.hookSpecificOutput.additionalContext, new RegExp(`EverOS project "${name}"`));
      assert.equal(engine.sessions.size, 0, "nothing opened at start");
      await run("capture", stop(cwd), box);
      assert.equal(engine.sessions.get(S).project_id, project);
      engine.sessions.clear();
    }
    const elsewhere = sandbox({ url: engine.url, key: KEY });
    const { json } = await run("session-start", start(tempDir()), elsewhere);
    assert.equal(json.systemMessage, undefined);
    assert.doesNotMatch(json.hookSpecificOutput.additionalContext, /everos_team_rules/);
  } finally { await engine.close(); }
});

test("SessionStart of a session switched off says so and asks the engine nothing", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  updateState(box.dataDir, S, { upload: false });
  try {
    const { json } = await run("session-start", { ...start("/w"), source: "resume" }, box);
    const [uploadLine, configLine] = json.systemMessage.split("\n");

    assert.equal(uploadLine, "EverOS: upload is off; destination: unbound/auto (not resolved). Automatic recall and saving are off; explicit memory tools remain available within session scope. /everos:on turns it back on.");
    assert.equal(configLine, "EverOS config: memory=all, lang=auto.");
    assert.deepEqual(engine.requests, []);
  } finally { await engine.close(); }
});

test("a session's switch outlives the state sweep; an old file without one does not", () => {
  const dir = tempDir();
  updateState(dir, "kept-off", { upload: false });
  // An old no-project flag no longer controls routing or retains the cache.
  updateState(dir, "kept-out", { attach: false });
  updateState(dir, "plain", {});
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  for (const id of ["kept-off", "kept-out", "plain"]) fs.utimesSync(statePath(dir, id), old, old);
  assert.equal(pruneState(dir), 2);
  assert.equal(readState(dir, "kept-off").upload, false);
  assert.equal(fs.existsSync(statePath(dir, "kept-out")), false);
  assert.equal(fs.existsSync(statePath(dir, "plain")), false);
});
