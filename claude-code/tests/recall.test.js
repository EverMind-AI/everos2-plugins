import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startFakeEngine, KEY, deadUrl } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { MEMORY_OPEN } from "../hooks/scripts/lib/render.js";

const checkout = fs.realpathSync(tempDir());
const SCRIPT = "hooks/scripts/recall.js";
const ask = (prompt, extra = {}) => ({ session_id: "s1", prompt, cwd: checkout, hook_event_name: "UserPromptSubmit", ...extra });
const item = (content, extra = {}) => ({
  id: `m-${content.length}`, scope: { kind: "project", id: "desktop" }, type: "message", version: 1, content,
  source: { subject: "bob", session: "x", project: "desktop", at: "2026-11-17T09:00:00Z" }, why: { route: "bm25", rank: 1 }, ...extra,
});

test("a prompt is searched with the key, and a hit is injected with a summary line", async () => {
  const engine = await startFakeEngine({
    searchFn: () => ({ items: [item("We use ruff, not black, in this repository.")], meta: { truncated: null, degraded: [] } }),
    profileFn: () => [
      { id: "p1", type: "profile_item", scope: { kind: "subject", id: "u1" }, data: { profile_kind: "user" }, content: "Prefers short answers." },
      { id: "p2", type: "profile_item", scope: { kind: "subject", id: "u1" }, data: { profile_kind: "user" }, content: "Works on the desktop console." },
    ],
  });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, json } = await runHookScript(SCRIPT, ask("which linter does this repository use?"), box.env);
    assert.equal(code, 0);
    const [search] = engine.only("POST", "/api/v3/memories/search");
    assert.equal(search.authorization, `Bearer ${KEY}`);
    assert.equal(search.body.query, "which linter does this repository use?");
    assert.equal(search.body.top_k, 100);
    assert.equal(search.body.types, undefined);
    assert.ok(search.body.budget.max_ms > 5000 && search.body.budget.max_ms <= 13800);
    // the engine records what this session, the one capture writes, was given
    assert.equal(search.body.caller_session_id, "s1");
    // the first recall of a session fetches the caller's profile concurrently via GET /memories?type=profile_item
    const profiles = engine.only("GET", "/api/v3/memories");
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].query.type, "profile_item");
    assert.equal(profiles[0].query.scope_kind, "subject");
    assert.equal(profiles[0].query.limit, "200");
    const block = json.hookSpecificOutput.additionalContext;
    assert.equal(json.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.ok(block.startsWith(MEMORY_OPEN));
    assert.ok(block.includes("- We use ruff, not black, in this repository. (bob, 2026-11-17)"));
    assert.ok(block.includes("- Prefers short answers."));
    assert.match(json.systemMessage, /^EverOS recalled 1 memory \(1 message\) \+ your profile$/);
  } finally { await engine.close(); }
});

test("a top document with room can reach 320 tokens and can revert to 80", async () => {
  // Put one detail between 80 and 160 tokens and another between 160 and 320.
  const text = "原".repeat(116) + "时限三天" + "后".repeat(140) + "节假日顺延" + "尾".repeat(30) + "超出上限";
  const engine = await startFakeEngine({
    searchFn: () => ({
      items: [item(text, {
        id: "chunk:c1",
        type: "collab.chunk",
        data: { project_id: "desktop", chunk: { id: "c1", title: "Runbook", text } },
      })],
      meta: { truncated: null, degraded: [] },
    }),
  });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    for (const setting of [undefined, "0", "1"]) {
      const env = { ...box.env, EVEROS_PLUGIN_LONG_DOCUMENTS: setting };
      const { code, json } = await runHookScript(SCRIPT, ask("what is the deadline in the runbook?"), env);
      assert.equal(code, 0);
      const block = json.hookSpecificOutput.additionalContext;
      assert.match(block, /Runbook/);
      assert.equal(block.includes("时限三天"), setting !== "0");
      assert.equal(block.includes("节假日顺延"), setting !== "0");
      assert.doesNotMatch(block, /超出上限/);
    }
  } finally { await engine.close(); }
});

test("what the projects' collab holds is injected too, from unified items[].data", async () => {
  const engine = await startFakeEngine({
    searchFn: () => ({
      items: [
        item("We use ruff, not black, in this repository."),
        item("60s", {
          id: "item:i1",
          type: "collab.item",
          scope: { kind: "project", id: "P" },
          evidence: { nature: "confirmed", speaker: "Ada", at: "2026-11-20T08:00:00Z" },
          data: {
            project_id: "P",
            current: true,
            routes: { items: 1 },
            item: { kind: "decision", entity: "booking-svc", attr: "timeout", value: "60s" },
          },
        }),
        item("Restart the poller when the queue stalls.", {
          id: "chunk:c1",
          type: "collab.chunk",
          scope: { kind: "project", id: "P" },
          data: {
            project_id: "P",
            routes: { chunks: 1 },
            chunk: { id: "c1", source_id: "s1", title: "Runbook", heading: "Restart", text: "Restart the poller when the queue stalls." },
          },
        }),
      ],
      meta: { truncated: null, degraded: [] },
    }),
  });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, json } = await runHookScript(SCRIPT, ask("how long is the booking timeout?"), box.env);
    assert.equal(code, 0);
    const block = json.hookSpecificOutput.additionalContext;
    assert.ok(block.includes("- We use ruff, not black, in this repository."));
    assert.ok(block.includes("Team knowledge (project P):\n- booking-svc · timeout: 60s [decision, current] (confirmed, Ada, 2026-11-20)"));
    assert.ok(block.includes("Documents (project P):\n- Runbook › Restart: Restart the poller when the queue stalls."));
    assert.match(json.systemMessage, /\+ 1 team note \+ 1 document passage — top: “booking-svc · timeout: 60s/);
  } finally { await engine.close(); }
});

test("a project kept as pages: its notes are injected as team knowledge, once", async () => {
  // the engine's unified answer: the note in `items` as `collab.page_note` with typed `data`
  const said = "When the queue stalls, the poller is restarted by hand.";
  const evidence = { nature: "summary", speaker: "Ada", at: "2026-11-20T08:00:00Z", quote: "restart the poller by hand" };
  const engine = await startFakeEngine({
    searchFn: () => ({
      items: [
        item(said, {
          id: "page_note:n1",
          type: "collab.page_note",
          scope: { kind: "project", id: "P" },
          evidence,
          data: {
            project_id: "P",
            routes: { page_notes: 1 },
            page_note: { id: "n1", entity_id: "e1", page: "booking-svc", section: "Operations", text: said, by: "Ada", at: "2026-11-20T08:00:00Z" },
          },
        }),
      ],
      meta: { truncated: null, degraded: [] },
    }),
  });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, json } = await runHookScript(SCRIPT, ask("what do we do when the booking queue stalls?"), box.env);
    assert.equal(code, 0);
    const block = json.hookSpecificOutput.additionalContext;
    assert.ok(block.includes(`Team knowledge (project P):\n- booking-svc › Operations: ${said} (summary, Ada, 2026-11-20: "restart the poller by hand")`), block);
    assert.equal(block.split("poller is restarted").length, 2, "said once");
    assert.ok(!block.includes("collab.page_note"));
    assert.match(json.systemMessage, /^EverOS 1 team note/);
  } finally { await engine.close(); }
});

test("no hits means no output at all", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, stdout } = await runHookScript(SCRIPT, ask("what did we decide about the lint step?"), box.env);
    assert.equal(code, 0);
    assert.equal(stdout, "");
    const verbose = await runHookScript(SCRIPT, ask("what did we decide about the lint step?"), {
      ...box.env, EVEROS_PLUGIN_VERBOSE: "1",
    });
    assert.match(verbose.json.systemMessage, /no relevant memory/);
  } finally { await engine.close(); }
});

test("a time-limited empty response is distinct from a completed empty search", async (t) => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY, plugin: { memory: "agent_memory" } });
  const prompt = ask("what did we decide about the lint step?");
  for (const response of [
    { meta: { truncated: { by: "time" }, degraded: [] } },
    { meta: { degraded: ["deadline"] } },
    { truncated: { by: "time" } },
  ]) {
    engine.setSearch(() => ({ items: [], ...response }));
    const { code, json } = await runHookScript(SCRIPT, prompt, {
      ...box.env, EVEROS_PLUGIN_DEBUG: "1", EVEROS_PLUGIN_VERBOSE: response.truncated ? "1" : "0",
    });
    assert.equal(code, 0);
    assert.match(json?.systemMessage ?? "", /timed out/i);
    assert.doesNotMatch(json.systemMessage, /no relevant memory/i);
    assert.equal(json.hookSpecificOutput, undefined);
  }
  const log = fs.readFileSync(path.join(box.dataDir, "debug.log"), "utf8");
  assert.match(log, /truncated=time/);
  assert.doesNotMatch(log, /no hits/);
});

test("partial search results keep their context and only time cuts flag a timeout", async (t) => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  const items = [item("Use ruff to lint this project.")];
  for (const by of ["time", "items", "chars"]) {
    engine.setSearch(() => ({ items, meta: { truncated: { by }, degraded: [] } }));
    const { json } = await runHookScript(SCRIPT, ask("how should we lint this project?"), box.env);
    assert.match(json.systemMessage, /recalled 1 memory/);
    assert.equal(/timed out/i.test(json.systemMessage), by === "time");
    assert.match(json.hookSpecificOutput.additionalContext, /Use ruff/);
    assert.doesNotMatch(json.hookSpecificOutput.additionalContext, /timed out/i);
  }
});

test("a slash command and a short prompt never reach the engine", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    await runHookScript(SCRIPT, ask("/clear"), box.env);
    await runHookScript(SCRIPT, ask("ok"), box.env);
    assert.equal(engine.requests.length, 0);
  } finally { await engine.close(); }
});

test("the profile is fetched via GET /memories?type=profile_item on the first recall and every tenth", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    for (let i = 0; i < 11; i += 1) await runHookScript(SCRIPT, ask("tell me about the lint step here"), box.env);
    const searches = engine.only("POST", "/api/v3/memories/search");
    assert.equal(searches.length, 11);
    const profiles = engine.only("GET", "/api/v3/memories");
    assert.equal(profiles.length, 2);
    assert.ok(profiles.every((p) => p.query.type === "profile_item"));
  } finally { await engine.close(); }
});

test("profile_item pagination joins all user items across pages and skips non-user items", async () => {
  const engine = await startFakeEngine({
    searchFn: () => ({ items: [item("We use ruff.")], meta: { truncated: null, degraded: [] } }),
    profileFn: ({ cursor }) => (
      !cursor
        ? {
            items: [
              { id: "p1", type: "profile_item", scope: { kind: "subject", id: "u1" }, data: { profile_kind: "user" }, content: "Fact one." },
              { id: "p2", type: "profile_item", scope: { kind: "subject", id: "u1" }, data: { profile_kind: "user" }, content: "Fact two." },
              { id: "pm", type: "profile_item", scope: { kind: "session", id: "g1" }, data: { profile_kind: "member" }, content: "Group member only." },
            ],
            next_cursor: "p2",
          }
        : {
            items: [
              { id: "p3", type: "profile_item", scope: { kind: "subject", id: "u1" }, data: { profile_kind: "user" }, content: "Fact three." },
              { id: "p4", type: "profile_item", scope: { kind: "subject", id: "u1" }, data: { profile_kind: "user" }, content: "Fact four." },
            ],
            next_cursor: null,
          }
    ),
  });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, json } = await runHookScript(SCRIPT, ask("what do you know about my preferences?"), box.env);
    assert.equal(code, 0);
    const profiles = engine.only("GET", "/api/v3/memories");
    assert.equal(profiles.length, 2);
    assert.equal(profiles[0].query.cursor, undefined);
    assert.equal(profiles[1].query.cursor, "p2");
    const block = json.hookSpecificOutput.additionalContext;
    for (const line of ["Fact one.", "Fact two.", "Fact three.", "Fact four."]) {
      assert.ok(block.includes(line), block);
    }
    assert.ok(!block.includes("Group member only."), block);
  } finally { await engine.close(); }
});

test("an unreachable engine or a refused key warns once per session, then stays silent", async () => {
  const engine = await startFakeEngine();
  try {
    for (const box of [sandbox({ url: await deadUrl(), key: KEY }), sandbox({ url: engine.url, key: "evk_wrong" })]) {
      const first = await runHookScript(SCRIPT, ask("what did we decide about the lint step?"), box.env);
      assert.equal(first.code, 0);
      assert.match(first.json.systemMessage, /(unreachable|refused the key \(401\)) — this prompt goes without memories\.$/);
      assert.equal(first.json.hookSpecificOutput, undefined);
      const second = await runHookScript(SCRIPT, ask("and what about the format step?"), box.env);
      assert.equal(second.stdout, "");
    }
  } finally { await engine.close(); }
});

test("a stalled engine is abandoned at the deadline", async () => {
  const engine = await startFakeEngine({ stall: true });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const started = Date.now();
    const { code, json } = await runHookScript(SCRIPT, ask("what did we decide about the lint step?"), { ...box.env, EVEROS_PLUGIN_RECALL_TIMEOUT_MS: "600" });
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 4000);
    assert.match(json.systemMessage, /not answering/);
  } finally { await engine.close(); }
});

test("not connected: recall is silent (SessionStart said so) and calls nothing", async () => {
  const box = sandbox({ client: null });
  const { code, stdout } = await runHookScript(SCRIPT, ask("what did we decide about the lint step?"), box.env);
  assert.equal(code, 0);
  assert.equal(stdout, "");
});

test("degraded routes in meta.degraded are logged when debug is enabled", async () => {
  const engine = await startFakeEngine({
    searchFn: () => ({
      items: [item("We use ruff, not black, in this repository.")],
      meta: { truncated: null, degraded: ["vector", "collab.vector"] },
    }),
  });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code } = await runHookScript(
      SCRIPT,
      ask("which linter does this repository use?"),
      { ...box.env, EVEROS_PLUGIN_DEBUG: "1" },
    );
    assert.equal(code, 0);
    const log = fs.readFileSync(path.join(box.dataDir, "debug.log"), "utf8");
    assert.match(log, /degraded routes: vector, collab\.vector/);
  } finally { await engine.close(); }
});
