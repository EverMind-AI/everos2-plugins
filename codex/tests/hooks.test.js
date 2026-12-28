import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox } from "./helpers/run-hook.js";

const meta = { internal_chat_message_metadata_passthrough: { turn_id: "turn-1" } };
const line = (i, payload) => JSON.stringify({ timestamp: `2026-11-18T10:00:0${i}.000Z`, ordinal: i, type: "response_item", payload: { ...payload, ...meta } });

/** A rollout with the host's scaffolding beside the user's words, as Codex writes it. */
function rollout(dir) {
  const file = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(file, [
    line(0, { type: "message", role: "developer", id: "d0", content: [{ type: "input_text", text: "<permissions instructions>" }] }),
    line(1, { type: "message", role: "user", id: "u1", content: [{ type: "input_text", text: "# AGENTS.md instructions for /w\nbe terse" }] }),
    line(2, { type: "message", role: "user", id: "u2", content: [{ type: "input_text", text: "list the files here" }] }),
    line(3, { type: "custom_tool_call", id: "c3", call_id: "call_1", name: "exec", input: "{\"cmd\":\"ls\"}" }),
    line(4, { type: "custom_tool_call_output", id: "o4", call_id: "call_1", output: [{ type: "output_text", text: "a.txt" }] }),
    line(5, { type: "message", role: "assistant", id: "a5", content: [{ type: "output_text", text: "One file: a.txt." }] }),
  ].join("\n"));
  return file;
}

test("Codex keeps the entire budgeted recall inline", () => {
  const { hooks } = JSON.parse(fs.readFileSync(new URL("../hooks/hooks.json", import.meta.url), "utf8"));
  // The ledger records the whole block before Codex can replace its middle with a file link.
  const recall = hooks.UserPromptSubmit.flatMap((group) => group.hooks)
    .find((hook) => hook.command?.endsWith(" recall.js"));
  assert.equal(recall?.type, "command");
  assert.equal(recall.additionalContextLimit, 0);
  const start = hooks.SessionStart[0].hooks[0];
  assert.equal(start.additionalContextLimit, 0);
  assert.ok(start.timeout > 9);
});

test("recall records the typed prompt; capture stores that turn as agent codex, scaffolding left out", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const transcript = rollout(box.home);
  const base = { session_id: "019a0000-0000-7000-8000-000000000001", turn_id: "turn-1", transcript_path: transcript, cwd: box.home };
  try {
    await runHookScript("hooks/scripts/recall.js", { ...base, hook_event_name: "UserPromptSubmit", prompt: "list the files here" }, box.env);
    const { code, stdout } = await runHookScript("hooks/scripts/capture.js", { ...base, hook_event_name: "Stop" }, box.env);
    assert.equal(code, 0);
    assert.equal(stdout, "");
    const [open] = engine.only("POST", "/api/v3/sessions");
    assert.equal(open.body.id, base.session_id);
    assert.deepEqual(open.body.agent, { name: "codex" });
    const [add] = engine.only("POST", "/api/v3/memories/add");
    assert.deepEqual(add.body.messages.map((m) => [m.message_id, m.role, m.content]), [
      ["user:u2", "user", "list the files here"],
      ["assistant:c3", "assistant", ""],
      ["tool:o4", "tool", "a.txt"],
      ["assistant:a5", "assistant", "One file: a.txt."],
    ]);
    // Sealing ends the session; a later turn would reopen it.
    await runHookScript("hooks/scripts/flush.js", { ...base, hook_event_name: "SessionEnd" }, box.env);
    assert.ok(engine.sessions.get(base.session_id).closed_at);
  } finally { await engine.close(); }
});

test("$everos:off (the skill) and the sentence everos on switch upload; nothing is captured while off", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const transcript = rollout(box.home);
  const base = { session_id: "019a0000-0000-7000-8000-000000000002", transcript_path: transcript, cwd: box.home };
  const ask = (prompt, turn_id) => runHookScript("hooks/scripts/recall.js", { ...base, turn_id, hook_event_name: "UserPromptSubmit", prompt }, box.env);
  try {
    const off = await ask("$everos:off", "turn-0");
    assert.equal(off.json.continue, false);
    assert.match(off.json.stopReason, /^EverOS: upload is off for this session\..* \$everos:on turns it back on\.$/);
    const offTurn = await ask("list the files here", "turn-1");
    assert.match(
      offTurn.json?.hookSpecificOutput?.additionalContext ?? "",
      /EverOS automatic memory is off for this conversation\. Do not call EverOS tools unless the user explicitly asks\./,
    );
    await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "turn-1", hook_event_name: "Stop" }, box.env);
    const guard = await runHookScript("hooks/scripts/tool-guard.js", { ...base, hook_event_name: "PreToolUse", tool_name: "mcp__everos__memory_search" }, box.env);
    assert.equal(guard.code, 0, guard.stderr);
    assert.equal(guard.stderr, "");
    assert.equal(guard.stdout, "", "upload off must not block explicit MCP tool calls");
    assert.deepEqual(engine.requests, []);

    const on = await ask("everos on", "turn-2");
    assert.match(on.json.stopReason, /upload is on again/);
    // A late Stop for turn-1 (which started while upload was off) must stay blocked.
    await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "turn-1", hook_event_name: "Stop" }, box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);

    // A new turn asked after everos on is captured cleanly.
    const meta3 = { internal_chat_message_metadata_passthrough: { turn_id: "turn-3" } };
    fs.appendFileSync(transcript, `\n${[
      JSON.stringify({ timestamp: "2026-11-18T10:01:00.000Z", ordinal: 6, type: "response_item", payload: { type: "message", role: "user", id: "u6", content: [{ type: "input_text", text: "check git status" }], ...meta3 } }),
      JSON.stringify({ timestamp: "2026-11-18T10:01:01.000Z", ordinal: 7, type: "response_item", payload: { type: "message", role: "assistant", id: "a7", content: [{ type: "output_text", text: "Working tree is clean." }], ...meta3 } }),
    ].join("\n")}`);
    await ask("check git status", "turn-3");
    await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "turn-3", hook_event_name: "Stop" }, box.env);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 1);
  } finally { await engine.close(); }
});

test("Codex desktop skill-mention links trigger upload/status switches and leave non-command skills alone", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const base = { session_id: "019a0000-0000-7000-8000-000000000006", cwd: box.home };
  const ask = (prompt, turn_id) => runHookScript("hooks/scripts/recall.js", { ...base, turn_id, hook_event_name: "UserPromptSubmit", prompt }, box.env);
  try {
    const off = await ask("[$everos:off](/Users/alice/.codex/plugins/cache/everos2/everos/2.0.0/skills/off/SKILL.md)", "turn-0");
    assert.equal(off.json.continue, false);
    assert.match(off.json.stopReason, /^EverOS: upload is off for this session\./);

    const st = await ask("[$everos:status?label=Everos%3A+Status](/Users/alice/.codex/plugins/cache/everos2/everos/2.0.0/skills/status/SKILL.md)", "turn-1");
    assert.equal(st.json.continue, false);
    assert.match(st.json.stopReason, /EverOS: upload is off/);
    assert.deepEqual(engine.requests, []);

    const on = await ask("[$everos:on](/Users/alice/.codex/plugins/cache/everos2/everos/2.0.0/skills/on/SKILL.md)", "turn-2");
    assert.equal(on.json.continue, false);
    assert.match(on.json.stopReason, /upload is on again/);

    // A regular skill link like project-memory must still pass through to recall/model.
    const pm = await ask("[$everos:project-memory](/Users/alice/.codex/plugins/cache/everos2/everos/2.0.0/skills/project-memory/SKILL.md) explain the architecture", "turn-3");
    assert.notEqual(pm.json?.continue, false);
    assert.equal(engine.only("POST", "/api/v3/memories/search").length, 1);
  } finally { await engine.close(); }
});

test("feedback language stays independent of recalled text and prompt language", async () => {
  const engine = await startFakeEngine({ searchFn: () => ({
    items: [{ id: "c1", type: "constraint", content: "Older tablets still require compatibility.", why: { route: "constraint", rank: 1 } }],
    meta: { truncated: null, degraded: [] },
  }) });
  const box = sandbox({ url: engine.url, key: KEY, plugin: { lang: "auto" } });
  try {
    const input = { session_id: "019a0000-0000-7000-8000-000000000041", cwd: box.home, turn_id: "test-1",
      hook_event_name: "UserPromptSubmit", prompt: "Should I remove the old API?", uiLanguage: "zh-CN" };
    const { json } = await runHookScript("hooks/scripts/recall.js", input, { ...box.env, LANG: "en_US" });
    const block = json.hookSpecificOutput.additionalContext;
    assert.match(block.split("\n")[1], /记忆不可信/);
    assert.match(block, /Older tablets still require compatibility/);
    assert.match(block, /Where recalled work memory disagrees/);
  } finally { await engine.close(); }
});

test("recall: the profile shows the caller's profile_item entries cleanly", async () => {
  const engine = await startFakeEngine({
    profileFn: () => [
      { id: "p1", type: "profile_item", scope: { kind: "subject", id: "u1" }, data: { profile_kind: "user" }, content: "- Prefers short answers." },
      { id: "p2", type: "profile_item", scope: { kind: "subject", id: "u1" }, data: { profile_kind: "user" }, content: "- Works late." },
    ],
  });
  const box = sandbox({ url: engine.url, key: KEY });
  const base = { session_id: "019a0000-0000-7000-8000-000000000005", turn_id: "turn-1", cwd: box.home };
  try {
    const { code, json } = await runHookScript("hooks/scripts/recall.js", { ...base, hook_event_name: "UserPromptSubmit", prompt: "how should you answer me?" }, box.env);
    assert.equal(code, 0);
    const [search] = engine.only("POST", "/api/v3/memories/search");
    const profiles = engine.only("GET", "/api/v3/memories");
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].query.type, "profile_item");
    assert.equal(profiles[0].query.scope_kind, "subject");
    assert.equal(profiles[0].query.limit, "200");
    const block = json.hookSpecificOutput.additionalContext;
    assert.ok(block.includes("Profile:\n- Prefers short answers.\n- Works late.\n"), block);
    assert.match(block.split("\n")[1], /In Markdown bold facts behind a choice/);
    assert.doesNotMatch(json.systemMessage ?? "", /🧠|用到的记忆/);
    assert.ok(!/user_profile|schema_version|description:/.test(block), block);
  } finally { await engine.close(); }
});

test("recall includes a possible replacement appended only to the unified item content", async () => {
  const value = "Orchid gateway deployed";
  const note = "[Possible replacement · item:change · verify scope, timing and status before applying] Please revert this release";
  const engine = await startFakeEngine({
    searchFn: () => ({
      items: [{
        id: "item:old", type: "collab.item", content: value + "\n" + note,
        scope: { kind: "project", id: "P" },
        data: { project_id: "P", item: { kind: "fact", value } },
      }],
      meta: { truncated: null, degraded: [] },
    }),
  });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, json } = await runHookScript("hooks/scripts/recall.js", {
      session_id: "orchid", turn_id: "turn-1", cwd: box.home,
      hook_event_name: "UserPromptSubmit", prompt: "What happened with the Orchid release?",
    }, box.env);
    assert.equal(code, 0);
    const block = json.hookSpecificOutput.additionalContext;
    assert.equal(block.split(value).length, 2);
    assert.ok(block.includes(note), block);
    assert.equal(engine.only("POST", "/api/v3/memories/search").length, 1);
  } finally { await engine.close(); }
});

test("recall: a project kept as pages has its notes injected as team knowledge, once", async () => {
  // the engine's unified answer: the note in `items` as `collab.page_note` with typed `data`
  const said = "When the queue stalls, the poller is restarted by hand.";
  const evidence = { nature: "summary", speaker: "Ada", at: "2026-11-20T08:00:00Z", quote: "restart the poller by hand" };
  const engine = await startFakeEngine({
    searchFn: () => ({
      items: [{
        id: "page_note:n1", type: "collab.page_note", scope: { kind: "project", id: "P" }, version: 1, content: said,
        source: { subject: "Ada", project: "P", at: "2026-11-20T08:00:00Z" }, why: { route: "collab", rank: 1 }, evidence,
        data: {
          project_id: "P", routes: { page_notes: 1 },
          page_note: { id: "n1", entity_id: "e1", page: "booking-svc", section: "Operations", text: said, by: "Ada", at: "2026-11-20T08:00:00Z" },
        },
      }],
      meta: { truncated: null, degraded: [] },
    }),
  });
  const box = sandbox({ url: engine.url, key: KEY });
  const base = { session_id: "019a0000-0000-7000-8000-000000000004", turn_id: "turn-1", cwd: box.home };
  try {
    const { code, json } = await runHookScript("hooks/scripts/recall.js", { ...base, hook_event_name: "UserPromptSubmit", prompt: "what do we do when the booking queue stalls?" }, box.env);
    assert.equal(code, 0);
    const block = json.hookSpecificOutput.additionalContext;
    assert.ok(block.includes(`Team knowledge (project P):\n- booking-svc › Operations: ${said} (summary, Ada, 2026-11-20: "restart the poller by hand")`), block);
    assert.equal(block.split("poller is restarted").length, 2, "said once");
    assert.ok(!block.includes("collab.page_note"));
  } finally { await engine.close(); }
});

test("SessionStart stays quiet on active sessions and shows the native-memory notice once", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const codexHome = path.join(box.home, "codex");
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, "config.toml"), "[features]\nmemories = true\n");
  const start = { session_id: "019a0000-0000-7000-8000-000000000003", cwd: box.home, hook_event_name: "SessionStart", source: "startup" };
  try {
    const first = await runHookScript("hooks/scripts/session-start.js", start, { ...box.env, CODEX_HOME: codexHome });
    assert.match(first.json.systemMessage, /^EverOS memory is on, and so is Codex's own/);
    const second = await runHookScript("hooks/scripts/session-start.js", start, { ...box.env, CODEX_HOME: codexHome });
    assert.equal(second.json.systemMessage, undefined);
  } finally { await engine.close(); }
});

test("Codex capture strips encrypted compaction.json on hadOffGap and on 410 session rotation", async () => {
  const SECRET_ENC_OFF = "ENC_PRIVATE_OFF_PAYLOAD_991";
  const SECRET_ENC_ROT = "ENC_PRE_410_PAYLOAD_882";

  // 1) hadOffGap: $everos:off -> private turn + compacted -> $everos:on -> Stop uploads boundary WITHOUT attachment.
  {
    const engine = await startFakeEngine();
    const box = sandbox({ url: engine.url, key: KEY });
    const file = path.join(box.home, "off-compact.jsonl");
    const sid = "019a0000-0000-7000-8000-000000000091";
    const mkMsg = (i, turn, role, text) => JSON.stringify({
      timestamp: `2026-11-18T11:00:${String(i).padStart(2, "0")}.000Z`,
      ordinal: i,
      type: "response_item",
      payload: {
        type: "message",
        role,
        id: `m${i}`,
        content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
        internal_chat_message_metadata_passthrough: { turn_id: turn },
      },
    });
    const mkCmp = (i, id, enc) => JSON.stringify({
      timestamp: `2026-11-18T11:00:${String(i).padStart(2, "0")}.000Z`,
      ordinal: i,
      type: "compacted",
      payload: { replacement_history: [{ type: "compaction", id, encrypted_content: enc }] },
    });
    fs.writeFileSync(file, [
      mkMsg(0, "t1", "user", "hello before off"),
      mkMsg(1, "t1", "assistant", "hi"),
    ].join("\n"));
    const base = { session_id: sid, transcript_path: file, cwd: box.home };
    try {
      await runHookScript("hooks/scripts/recall.js", { ...base, turn_id: "t1", hook_event_name: "UserPromptSubmit", prompt: "hello before off" }, box.env);
      await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "t1", hook_event_name: "Stop" }, box.env);
      await runHookScript("hooks/scripts/recall.js", { ...base, turn_id: "t-off", hook_event_name: "UserPromptSubmit", prompt: "$everos:off" }, box.env);

      // Private turn + encrypted compaction while off.
      fs.appendFileSync(file, `\n${[
        mkMsg(2, "t2", "user", "PRIVATE_OFF_SECRET"),
        mkMsg(3, "t2", "assistant", "kept private"),
        mkCmp(4, "cmp_off", SECRET_ENC_OFF),
      ].join("\n")}`);

      await runHookScript("hooks/scripts/recall.js", { ...base, turn_id: "t-on", hook_event_name: "UserPromptSubmit", prompt: "$everos:on" }, box.env);
      fs.appendFileSync(file, `\n${[
        mkMsg(5, "t3", "user", "back online"),
        mkMsg(6, "t3", "assistant", "welcome back"),
      ].join("\n")}`);
      await runHookScript("hooks/scripts/recall.js", { ...base, turn_id: "t3", hook_event_name: "UserPromptSubmit", prompt: "back online" }, box.env);
      await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "t3", hook_event_name: "Stop" }, box.env);

      const adds = engine.only("POST", "/api/v3/memories/add");
      const allMsgs = adds.flatMap((r) => r.body.messages ?? []);
      assert.ok(!JSON.stringify(allMsgs).includes(SECRET_ENC_OFF));
      const cmp = allMsgs.find((m) => m.role === "compaction");
      assert.ok(cmp, "expected compaction boundary after /on");
      assert.equal(cmp.content, "");
      assert.equal("attachments" in cmp, false);
    } finally { await engine.close(); }
  }

  // 2) 410 rotation: purged session rotates to -r2 and strips encrypted compaction.json attachment.
  {
    const sid = "019a0000-0000-7000-8000-000000000092";
    const engine = await startFakeEngine();
    const box = sandbox({ url: engine.url, key: KEY });
    const file = path.join(box.home, "rot-compact.jsonl");
    const mkMsg = (i, turn, role, text) => JSON.stringify({
      timestamp: `2026-11-18T12:00:${String(i).padStart(2, "0")}.000Z`,
      ordinal: i,
      type: "response_item",
      payload: {
        type: "message",
        role,
        id: `r${i}`,
        content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
        internal_chat_message_metadata_passthrough: { turn_id: turn },
      },
    });
    fs.writeFileSync(file, [
      mkMsg(0, "t1", "user", "old forgotten turn"),
      mkMsg(1, "t1", "assistant", "old answer"),
      JSON.stringify({
        timestamp: "2026-11-18T12:00:02.000Z",
        ordinal: 2,
        type: "compacted",
        payload: { replacement_history: [{ type: "compaction", id: "cmp_pre410", encrypted_content: SECRET_ENC_ROT }] },
      }),
      mkMsg(3, "t2", "user", "fresh turn after purge"),
      mkMsg(4, "t2", "assistant", "fresh answer"),
    ].join("\n"));
    const base = { session_id: sid, transcript_path: file, cwd: box.home };
    try {
      // A confirmed destination survives the purge. With no prior evidence
      // the same prompt is covered by the no-replacement recovery test.
      await runHookScript("hooks/scripts/recall.js", { ...base, turn_id: "t1", hook_event_name: "UserPromptSubmit", prompt: "old forgotten turn" }, box.env);
      assert.ok(engine.sessions.has(sid));
      const gone = await engine.fetchImpl(`${engine.url}/api/v3/purge`, {
        method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ id: sid }),
      });
      assert.equal(gone.status, 200);
      await runHookScript("hooks/scripts/recall.js", { ...base, turn_id: "t2", hook_event_name: "UserPromptSubmit", prompt: "fresh turn after purge" }, box.env);
      await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "t2", hook_event_name: "Stop" }, box.env);

      const rotatedAdds = engine.only("POST", "/api/v3/memories/add").filter((r) => r.body.session_id.endsWith("-r2"));
      assert.ok(rotatedAdds.length >= 1, "expected writes to rotated -r2 session");
      const msgs = rotatedAdds.flatMap((r) => r.body.messages ?? []);
      assert.ok(!JSON.stringify(msgs).includes(SECRET_ENC_ROT), "pre-410 compaction.json must never enter -r2");
      const cmp = msgs.find((m) => m.role === "compaction");
      assert.ok(cmp, "expected empty compaction boundary on -r2");
      assert.equal(cmp.content, "");
      assert.equal("attachments" in cmp, false);
    } finally { await engine.close(); }
  }
});

test("410 rotation blocks re-upload of pre-410 committed turn on duplicate/fallback Stop while allowing fresh post-410 turn", async () => {
  const RED_SECRET = "remember old deleted token CODEX_PRE_410_DELETED_SECRET";
  const GREEN_FRESH = "fresh question after purge CODEX_POST_410_FRESH_TURN";
  const mkMsg = (i, turn, role, text) => JSON.stringify({
    timestamp: `2026-12-18T08:00:${String(i).padStart(2, "0")}.000Z`,
    ordinal: i,
    type: "response_item",
    payload: {
      type: "message",
      role,
      id: `r${i}`,
      content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
      internal_chat_message_metadata_passthrough: { turn_id: turn },
    },
  });

  const mkReasoning = (i, turn) => JSON.stringify({
    timestamp: `2026-12-18T08:00:${String(i).padStart(2, "0")}.000Z`,
    ordinal: i,
    type: "response_item",
    payload: {
      type: "reasoning",
      id: `rs${i}`,
      summary: [{ type: "summary_text", text: "internal reasoning" }],
      internal_chat_message_metadata_passthrough: { turn_id: turn },
    },
  });

  // Scenario A: recall rotates to -r2 before Stop; fallback Stop without turn_id reads committed Turn 1 (with trailing reasoning item).
  {
    const sid = "019a0000-0000-7000-8000-000000000093";
    const engine = await startFakeEngine();
    const box = sandbox({ url: engine.url, key: KEY });
    const file = path.join(box.home, "codex-410-a.jsonl");
    const t1Lines = [mkMsg(0, "t1", "user", RED_SECRET), mkMsg(1, "t1", "assistant", "Old answer"), mkReasoning(2, "t1")];
    fs.writeFileSync(file, `${t1Lines.join("\n")}\n`);
    const base = { session_id: sid, transcript_path: file, cwd: box.home };
    try {
      const r1 = await runHookScript("hooks/scripts/recall.js", { ...base, turn_id: "t1", hook_event_name: "UserPromptSubmit", prompt: RED_SECRET }, box.env);
      assert.equal(r1.code, 0);
      const c1 = await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "t1", hook_event_name: "Stop" }, box.env);
      assert.equal(c1.code, 0);
      assert.ok(engine.sessions.has(sid));

      const gone = await engine.fetchImpl(`${engine.url}/api/v3/purge`, {
        method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ id: sid }),
      });
      assert.equal(gone.status, 200);

      // Turn 2 recall rotates S1 -> S1-r2 before Turn 2 hits disk.
      const r2 = await runHookScript("hooks/scripts/recall.js", { ...base, turn_id: "t2", hook_event_name: "UserPromptSubmit", prompt: GREEN_FRESH }, box.env);
      assert.equal(r2.code, 0);
      assert.equal(engine.sessions.has(`${sid}-r2`), true);
      const addsBefore = engine.only("POST", "/api/v3/memories/add").length;
      // Fallback Stop with no turn_id falls back to t1.
      const fallbackStop = await runHookScript("hooks/scripts/capture.js", { ...base, hook_event_name: "Stop" }, box.env);
      assert.equal(fallbackStop.code, 0);
      assert.equal(engine.only("POST", "/api/v3/memories/add").slice(addsBefore).length, 0, "pre-410 turn must not resurrect into -r2");

      // GREEN: Once Turn 2 flushes to disk, capture uploads it cleanly into -r2.
      fs.appendFileSync(file, `${[mkMsg(3, "t2", "user", GREEN_FRESH), mkMsg(4, "t2", "assistant", "Fresh answer")].join("\n")}\n`);
      const c2 = await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "t2", hook_event_name: "Stop" }, box.env);
      assert.equal(c2.code, 0);
      const r2Turns = engine.sessions.get(`${sid}-r2`)?.turns ?? [];
      assert.ok(JSON.stringify(r2Turns).includes(GREEN_FRESH), "fresh post-410 turn must upload to -r2");
      assert.ok(!JSON.stringify(r2Turns).includes(RED_SECRET), "deleted pre-410 turn must remain absent from -r2");
    } finally { await engine.close(); }
  }

  // Scenario B: Duplicate Stop on t1 runs directly without prior recall; ensureSessionDetail rotates 410.
  {
    const sid = "019a0000-0000-7000-8000-000000000094";
    const engine = await startFakeEngine();
    const box = sandbox({ url: engine.url, key: KEY });
    const file = path.join(box.home, "codex-410-b.jsonl");
    fs.writeFileSync(file, `${[mkMsg(0, "t1", "user", RED_SECRET), mkMsg(1, "t1", "assistant", "Old answer"), mkReasoning(2, "t1")].join("\n")}\n`);
    const base = { session_id: sid, transcript_path: file, cwd: box.home };
    try {
      const r1 = await runHookScript("hooks/scripts/recall.js", { ...base, turn_id: "t1", hook_event_name: "UserPromptSubmit", prompt: RED_SECRET }, box.env);
      assert.equal(r1.code, 0);
      const c1 = await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "t1", hook_event_name: "Stop" }, box.env);
      assert.equal(c1.code, 0);
      const gone = await engine.fetchImpl(`${engine.url}/api/v3/purge`, {
        method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ id: sid }),
      });
      assert.equal(gone.status, 200);

      const addsBefore = engine.only("POST", "/api/v3/memories/add").length;
      const dupStop = await runHookScript("hooks/scripts/capture.js", { ...base, turn_id: "t1", hook_event_name: "Stop" }, box.env);
      assert.equal(dupStop.code, 0);
      assert.equal(engine.sessions.has(`${sid}-r2`), true);
      assert.equal(engine.only("POST", "/api/v3/memories/add").slice(addsBefore).length, 0, "duplicate Stop rotating on 410 must not re-upload pre-410 turn");
    } finally { await engine.close(); }
  }
});
