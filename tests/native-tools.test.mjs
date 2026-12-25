import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hosts as registry } from "../build/plugin-registry.mjs";
import { KEY, startFakeEngine } from "../claude-code/tests/helpers/fake-engine.js";

const TEAM_MCP_TOOLS = new Set([
  "read", "board", "current", "decide", "push", "wiki_create", "task",
  "task_create", "task_update", "task_handoff", "task_deliver", "tasks",
  "task_brief", "navigation", "wiki_index", "wiki_read", "wiki_search",
  "search", "source", "retract", "resolve", "cards", "inbox",
]);

/**
 * Mirrors backend `bound_project()` (`src/everos/service/collab/agent.py`) and
 * `memories.py` MCP search validation: whenever a project-scoped `memory_search`
 * carries `caller_session_id` or a team tool carries `session`, that session
 * must already exist in the engine's `sessions` table.
 */
function strictSessionMcp(params, { sessions }) {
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
        content: [{
          type: "text",
          text: JSON.stringify({
            code: "not_found",
            message: "Calling session not found. Refresh the session.",
            retryable: false,
            details: null,
          }),
        }],
      };
    }
    if (!held.project_id) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: JSON.stringify({
            code: "forbidden",
            message: "A personal session cannot use team tools.",
            retryable: false,
            details: null,
          }),
        }],
      };
    }
    if (args.project_id && args.project_id !== "current" && args.project_id !== held.project_id) {
      return {
        isError: true,
        content: [{
          type: "text",
          text: JSON.stringify({
            code: "invalid_argument",
            message: "The requested project does not match this session.",
            retryable: false,
            details: null,
          }),
        }],
      };
    }
  }
  return {
    isError: false,
    content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name, args }) }],
  };
}

function makeConfig(engineUrl, dataDir, extra = {}) {
  return {
    url: engineUrl,
    key: KEY,
    subject: "alice",
    profile: "default",
    dataDir,
    memory: "all",
    tier: "medium",
    track: "work",
    lang: "en",
    ...extra,
  };
}

test("unopened native-tool sessions never send nonexistent session IDs across all generic hosts", async () => {
  const hosts = Object.keys(registry).filter(host => registry[host].generic);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-native-unopened-"));
  const engine = await startFakeEngine({
    anchors: { [`path=${home}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    mcpFn: strictSessionMcp,
  });
  try {
    for (const host of hosts) {
      const { executeNativeTool } = await import(`../${host}/hooks/scripts/lib/native-tools.js`);
      const dataDir = path.join(home, `data-${host}`);
      const config = makeConfig(engine.url, dataDir);
      const hostSessionId = `${host}-fresh-turn1`;

      const byExplicitProject = await executeNativeTool(
        "everos_memory_search",
        { query: "gateway", project_id: "proj-1" },
        { cwd: home, hostSessionId, config },
      );
      assert.equal(byExplicitProject.ok, true, `${host} explicit project search failed: ${byExplicitProject.text}`);
      assert.equal("caller_session_id" in engine.only("POST", "/mcp").at(-1).body.params.arguments, false, `${host} must omit caller_session_id when session is unopened`);

      const byCurrent = await executeNativeTool(
        "everos_memory_search",
        { query: "gateway", project_id: "current" },
        { cwd: home, hostSessionId, config },
      );
      assert.equal(byCurrent.ok, true, `${host} current project search failed: ${byCurrent.text}`);
      assert.equal("caller_session_id" in engine.only("POST", "/mcp").at(-1).body.params.arguments, false, `${host} must omit caller_session_id for current search on unopened session`);

      const personalSearch = await executeNativeTool(
        "everos_memory_search",
        { query: "gateway" },
        { cwd: home, hostSessionId, config },
      );
      assert.equal(personalSearch.ok, true, `${host} personal search failed: ${personalSearch.text}`);
      assert.equal("caller_session_id" in engine.only("POST", "/mcp").at(-1).body.params.arguments, false, `${host} must omit caller_session_id for personal search on unopened session`);

      const ctxExplicit = await executeNativeTool(
        "everos_project_context",
        { project_id: "proj-1" },
        { cwd: home, hostSessionId, config },
      );
      assert.equal(ctxExplicit.ok, true, `${host} everos_project_context(project_id) failed: ${ctxExplicit.text}`);
      assert.equal("session" in engine.only("POST", "/mcp").at(-1).body.params.arguments, false, `${host} must omit session on unopened everos_project_context`);

      const ctxAuto = await executeNativeTool(
        "everos_project_context",
        {},
        { cwd: home, hostSessionId, config },
      );
      assert.equal(ctxAuto.ok, true, `${host} everos_project_context({}) failed: ${ctxAuto.text}`);
      assert.equal("session" in engine.only("POST", "/mcp").at(-1).body.params.arguments, false, `${host} must omit session on unopened everos_project_context({})`);
    }
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 0, "unopened unbound calls should succeed without opening sessions");
  } finally {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("native tools open a missing session once but require a confirmed destination to create a replacement after 410", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-native-heal-"));
  const engine = await startFakeEngine({
    anchors: { [`path=${home}`]: "proj-1" },
    projectNames: { "proj-1": "Demo" },
    purged: ["s-gone"],
    mcpFn: strictSessionMcp,
  });
  try {
    const { executeNativeTool } = await import("../dsh/hooks/scripts/lib/native-tools.js");
    const { connectionKey, readState, writeState } = await import("../dsh/hooks/scripts/lib/state.js");
    const dataDir = path.join(home, "data");
    const config = makeConfig(engine.url, dataDir);
    const connKey = connectionKey(config);

    // 1. Simulate SessionStart notice caching `project: { id: "proj-1" }` while recall skipped Turn 1
    writeState(dataDir, "s-cached", {
      upload: true,
      destination: "auto",
      connKey,
      project: { id: "proj-1", name: "Demo" },
      wrote: false,
      recalls: 0,
    });
    const healedSearch = await executeNativeTool(
      "everos_memory_search",
      { query: "policy", project_id: "current" },
      { cwd: home, hostSessionId: "s-cached", config },
    );
    assert.equal(healedSearch.ok, true, `expected self-heal to succeed, got: ${healedSearch.text}`);
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 1, "must open own session once");
    assert.equal(engine.only("POST", "/mcp").length, 2, "must attempt once and retry once after opening");
    const retriedArgs = engine.only("POST", "/mcp").at(-1).body.params.arguments;
    assert.equal(retriedArgs.project_id, "proj-1");
    assert.equal(retriedArgs.caller_session_id, "s-cached");

    // Subsequent call uses the already-opened session on the first try
    const navRes = await executeNativeTool(
      "everos_project_context",
      {},
      { cwd: home, hostSessionId: "s-cached", config },
    );
    assert.equal(navRes.ok, true, `subsequent navigation failed: ${navRes.text}`);
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 1, "must not reopen already-opened session");
    assert.equal(engine.only("POST", "/mcp").length, 3);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.arguments.session, "s-cached");

    // 2. The first open confirmed the project even though no turn was written.
    assert.equal(readState(dataDir, "s-cached").autoConfirmed, true);
    assert.equal(readState(dataDir, "s-cached").wrote, false);
    engine.sessions.delete("s-cached");
    engine.purged.add("s-cached");
    const mcpBeforeRotation = engine.only("POST", "/mcp").length;
    const rotatedRes = await executeNativeTool(
      "everos_memory_search",
      { query: "policy", project_id: "current" },
      { cwd: home, hostSessionId: "s-cached", config },
    );
    assert.equal(rotatedRes.ok, true, `expected 410 rotation self-heal to succeed, got: ${rotatedRes.text}`);
    assert.equal(engine.only("POST", "/mcp").length, mcpBeforeRotation + 2);
    const rotatedArgs = engine.only("POST", "/mcp").at(-1).body.params.arguments;
    assert.equal(rotatedArgs.caller_session_id, "s-cached-r2");
    assert.equal(rotatedArgs.project_id, "proj-1");
    assert.equal(engine.sessions.get("s-cached-r2").project_id, "proj-1");

    // 3. A SessionStart hint alone cannot prove where a purged conversation belonged.
    writeState(dataDir, "s-gone", {
      upload: true,
      destination: "auto",
      connKey,
      project: { id: "proj-1", name: "Demo" },
      wrote: false,
      recalls: 0,
    });
    const mcpBeforeGone = engine.only("POST", "/mcp").length;
    const unconfirmed = await executeNativeTool(
      "everos_memory_search",
      { query: "policy", project_id: "current" },
      { cwd: home, hostSessionId: "s-gone", config },
    );
    assert.equal(unconfirmed.ok, false);
    assert.match(unconfirmed.text, /Calling session not found/);
    assert.equal(engine.only("POST", "/mcp").length, mcpBeforeGone + 1, "no fallback search");
    assert.equal(engine.only("POST", "/api/v3/sessions").at(-1).body.id, "s-gone");
    assert.equal(engine.only("GET", "/api/v3/sessions/s-gone-r2").length, 1);
    assert.equal(engine.sessions.has("s-gone-r2"), false);
    assert.equal(readState(dataDir, "s-gone").autoPaused, true);
    assert.equal(readState(dataDir, "s-gone").engineSessionId, undefined);
  } finally {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("native-tools security boundaries: foreign session, cross-project, personal mode, upload off, and connection switch", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-native-sec-"));
  const engine = await startFakeEngine({
    anchors: { [`path=${home}`]: "proj-1" },
    projectNames: { "proj-1": "Demo", "proj-2": "Other" },
    projects: [
      { id: "proj-1", name: "Demo", access: "member" },
      { id: "proj-2", name: "Other", access: "member" },
    ],
    mcpFn: strictSessionMcp,
  });
  try {
    const { executeNativeTool } = await import("../dsh/hooks/scripts/lib/native-tools.js");
    const { connectionKey, writeState } = await import("../dsh/hooks/scripts/lib/state.js");
    const dataDir = path.join(home, "data");
    const config = makeConfig(engine.url, dataDir);
    const connKey = connectionKey(config);

    // 1. Foreign session on unbound session must NOT self-heal or open a session
    const foreignRes = await executeNativeTool(
      "everos_board",
      { session: "foreign-sid" },
      { cwd: home, hostSessionId: "s-unbound", config },
    );
    assert.equal(foreignRes.ok, false);
    assert.match(foreignRes.text, /Calling session not found/);
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 0, "foreign session must never trigger session open");
    assert.equal(engine.only("POST", "/mcp").length, 1, "foreign session must never retry");

    // 2. Explicit reads target another project without moving or opening the local conversation.
    writeState(dataDir, "s-bound", {
      upload: true,
      destination: "auto",
      connKey,
      project: { id: "proj-1", name: "Demo" },
      wrote: true,
    });
    const mcpBeforeCross = engine.only("POST", "/mcp").length;
    const context = { cwd: home, hostSessionId: "s-bound", config };
    for (const [tool, args] of [
      ["everos_memory_search", { query: "notes", project_id: "proj-2" }],
      ["everos_board", { project_id: "proj-2" }],
    ]) {
      const crossProj = await executeNativeTool(tool, args, context);
      assert.equal(crossProj.ok, true, crossProj.text);
      const sent = engine.only("POST", "/mcp").at(-1).body.params.arguments;
      assert.equal(sent.project_id, "proj-2");
      assert.equal("caller_session_id" in sent, false);
      assert.equal("session" in sent, false);
    }
    assert.equal(engine.only("POST", "/mcp").length, mcpBeforeCross + 2);
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);
    // The same requests carrying the first project's session and any write
    // against another project must still fail before reaching the server.
    for (const [tool, args] of [
      ["everos_memory_search", { query: "notes", project_id: "proj-2", caller_session_id: "s-bound" }],
      ["everos_board", { project_id: "proj-2", session: "s-bound" }],
      ["everos_task", { project_id: "proj-2", action: "create", title: "wrong project" }],
    ]) {
      const denied = await executeNativeTool(tool, args, context);
      assert.equal(denied.ok, false);
      assert.match(denied.text, /differs from this conversation/);
    }
    assert.equal(engine.only("POST", "/mcp").length, mcpBeforeCross + 2);

    // 3. Opened session (`wrote: true`) still sends caller_session_id on personal search
    const openedPersonal = await executeNativeTool(
      "everos_memory_search",
      { query: "notes" },
      { cwd: home, hostSessionId: "s-bound", config },
    );
    assert.equal(openedPersonal.ok, true);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.arguments.caller_session_id, "s-bound");

    // 4. Unconfirmed personal mode omits caller_session_id; confirmed personal mode includes it
    writeState(dataDir, "s-pers-unconf", {
      upload: true,
      destination: "personal",
      connKey,
      personalConfirmed: false,
      wrote: false,
    });
    const persUnconf = await executeNativeTool(
      "everos_memory_search",
      { query: "my notes" },
      { cwd: home, hostSessionId: "s-pers-unconf", config },
    );
    assert.equal(persUnconf.ok, true);
    assert.equal("caller_session_id" in engine.only("POST", "/mcp").at(-1).body.params.arguments, false);

    writeState(dataDir, "s-pers-conf", {
      upload: true,
      destination: "personal",
      connKey,
      personalConfirmed: true,
      wrote: false,
    });
    const persConf = await executeNativeTool(
      "everos_memory_search",
      { query: "my notes" },
      { cwd: home, hostSessionId: "s-pers-conf", config },
    );
    assert.equal(persConf.ok, true);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.arguments.caller_session_id, "s-pers-conf");

    // 5. Same-identity rotation (profile rename / key rotation on same URL+subject) preserves
    // the conversation binding (sessionBinding === "rotate"), whereas switching to a different
    // subject/target pauses and denies with zero MCP calls instead of leaking `wrote: true`.
    const rotatedConfig = makeConfig(engine.url, dataDir, { profile: "other-profile" });
    const rotatedRes = await executeNativeTool(
      "everos_memory_search",
      { query: "notes" },
      { cwd: home, hostSessionId: "s-bound", config: rotatedConfig },
    );
    assert.equal(rotatedRes.ok, true);
    assert.equal(engine.only("POST", "/mcp").at(-1).body.params.arguments.caller_session_id, "s-bound");

    const mcpBeforeSwitch = engine.only("POST", "/mcp").length;
    const otherSubjectConfig = makeConfig(engine.url, dataDir, { profile: "other-profile", subject: "bob" });
    const switchedRes = await executeNativeTool(
      "everos_memory_search",
      { query: "notes" },
      { cwd: home, hostSessionId: "s-bound", config: otherSubjectConfig },
    );
    assert.equal(switchedRes.ok, false);
    assert.equal(engine.only("POST", "/mcp").length, mcpBeforeSwitch);

    // 6. Upload off still allows explicit search (decoupled from automatic recording) without opening a recording session
    writeState(dataDir, "s-off", { upload: false, destination: "auto", connKey });
    const mcpBeforeOff = engine.only("POST", "/mcp").length;
    const offRes = await executeNativeTool(
      "everos_memory_search",
      { query: "explicit-while-off", project_id: "proj-1" },
      { cwd: home, hostSessionId: "s-off", config },
    );
    assert.equal(offRes.ok, true);
    assert.equal(engine.only("POST", "/mcp").length, mcpBeforeOff + 1);
    assert.equal(engine.only("POST", "/api/v3/sessions").length, 0);
  } finally {
    await engine.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
