import { hosts } from "../build/plugin-registry.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../codex/hooks/scripts/lib/config.js";
import { projectToolInput } from "../codex/hooks/scripts/lib/project-tools.js";
import { ensureConnectionScope, updateState } from "../codex/hooks/scripts/lib/state.js";
import { connector } from "../codex/hooks/scripts/lib/connectors.js";
import { runWorkspaceTool } from "../codex/hooks/scripts/lib/workspace.js";

const homeFor = t => {
  const home = mkdtempSync(join(tmpdir(), "everos-setup-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
};

test("a fresh standalone MCP host can diagnose setup without a key or server", t => {
  const home = homeFor(t);
  const requests = [
    { id: 1, method: "tools/list", params: {} },
    { id: 2, method: "tools/call", params: { name: "everos_status", arguments: {} } },
  ].map(r => JSON.stringify({ jsonrpc: "2.0", ...r }) + "\n").join("");
  for (const host of Object.keys(hosts).filter(id => !hosts[id].embedded)) {
    const script = fileURLToPath(new URL(`../${host}/mcp.js`, import.meta.url));
    const out = execFileSync(process.execPath, [script], {
      cwd: home, env: { HOME: home, PATH: process.env.PATH }, input: requests,
      encoding: "utf8", timeout: 15000,
    });
    const replies = out.trim().split("\n").map(line => JSON.parse(line));
    const names = replies.find(r => r.id === 1).result.tools.map(t => t.name);
    assert.deepEqual(names.sort(), host === "codex"
      ? ["everos_join", "everos_project_history", "everos_project_init", "everos_status"]
      : ["everos_join", "everos_status"], host);
    const status = JSON.parse(replies.find(r => r.id === 2).result.content[0].text);
    assert.equal(status.connection, "not_configured");
    assert.equal(status.plugin, "loaded");
    assert.ok(status.version);
    assert.deepEqual(status.capabilities, ["everos_project_init", "everos_connector"]);
  }
});

test("project setup follows the current session and rejects unexpected fields before connecting", async t => {
  const env = { HOME: homeFor(t) };
  const config = loadConfig(env);
  const id = "setup";
  ensureConnectionScope(config.dataDir, id, config);
  updateState(config.dataDir, id, { initialProject: "original" });
  assert.deepEqual(projectToolInput("everos_connector", { action: "list" }, id, config), {});
  assert.ok(projectToolInput("everos_connector", { action: "sync", project_id: "other" }, id, config).deny);
  assert.ok(projectToolInput("everos_project_init", { project_id: "other" }, id, config).deny);
  updateState(config.dataDir, id, { targetPaused: true });
  assert.ok(projectToolInput("everos_connector", { action: "list" }, id, config).deny);
  updateState(config.dataDir, id, { targetPaused: false });
  updateState(config.dataDir, id, { destination: "personal" });
  assert.ok(projectToolInput("everos_connector", { action: "list" }, id, config).deny);
  for (const tool of ["everos_project_init", "everos_connector"]) {
    assert.ok(projectToolInput(tool, {}, id, config).deny);
    const result = await runWorkspaceTool(tool, { token: "not-a-credential" }, { env, config });
    assert.equal(result.ok, false);
    assert.match(result.text, /Invalid arguments/);
    assert.doesNotMatch(result.text, /not-a-credential/);
  }
  updateState(config.dataDir, id, { destination: "project", boundProject: { id: "here" } });
  assert.deepEqual(projectToolInput("everos_connector", { action: "list" }, id, config), {});
  assert.deepEqual(projectToolInput("read", { project_id: "elsewhere", ref: "wiki:index.md" }, id, config), {});
  for (const args of [{ action: "list", name: "extra" }, { action: "list", project_id: "elsewhere" }, { action: "sync" }]) {
    assert.ok(projectToolInput("everos_connector", args, id, config).deny);
  }
  assert.ok(projectToolInput("task_create", { project_id: "elsewhere" }, id, config).deny);
  assert.ok(projectToolInput("read", { project_id: "elsewhere", session: "foreign" }, id, config).deny);
  const extra = await runWorkspaceTool("everos_connector", { action: "list", name: "extra" }, { env, config });
  assert.match(extra.text, /action=list alone/);
  for (const tool of ["everos_project_init", "everos_connector"]) {
    assert.ok(projectToolInput(tool, { project_id: "elsewhere" }, id, config).deny);
    assert.ok(projectToolInput(tool, {}, id, config).deny);
    assert.deepEqual(projectToolInput(tool, { project_id: "here" }, id, config), {});
  }
  // memory_audit rewrites project_id="current" without injecting caller_session_id,
  // denies foreign project_id, and passes through omitted or "*" project_id.
  assert.deepEqual(projectToolInput("memory_audit", { contains: "x" }, id, config), {});
  assert.deepEqual(projectToolInput("memory_audit", { project_id: "*", contains: "x" }, id, config), {});
  assert.deepEqual(projectToolInput("memory_audit", { project_id: "here", contains: "x" }, id, config), {});
  assert.deepEqual(
    projectToolInput("memory_audit", { project_id: "current", contains: "x" }, id, config),
    { updatedInput: { project_id: "here", contains: "x" } },
  );
  assert.ok(projectToolInput("memory_audit", { project_id: "elsewhere", contains: "x" }, id, config).deny);
});

test("native hosts diagnose an empty install without acquiring a credential", async t => {
  const env = { HOME: homeFor(t) };
  for (const host of Object.keys(hosts).filter(id => hosts[id].native)) {
    const { NATIVE_TOOLS, executeNativeTool } = await import(`../${host}/hooks/scripts/lib/native-tools.js`);
    const registered = new Set(NATIVE_TOOLS.map(tool => tool.name));
    for (const name of ["everos_join", "everos_status", "everos_project_init", "everos_connector"]) {
      assert.ok(registered.has(name));
    }
    const status = await executeNativeTool("everos_status", {}, { env, cwd: env.HOME });
    assert.equal(status.ok, true);
    assert.match(status.text, /not_configured/);
  }
});

test("everos_connector updates use POST rather than PATCH", async () => {
  const seen = [];
  const row = {
    id: "c1",
    project_id: "p1",
    name: "github",
    source: "github",
    mode: "auto",
    every_minutes: 0,
    has_credentials: true,
    health: "ok",
    config: { repos: ["org/repo"] },
    runs: [],
  };
  const res = await connector({
    args: { project_id: "p1", connector_id: "c1", action: "pause" },
    projects: [{ id: "p1", name: "Proj" }],
    request: async (method, route, body) => {
      seen.push({ method, route, body });
      if (method === "GET" && route === "/connectors/c1") return row;
      if (method === "POST" && route === "/connectors/c1") return { ...row, ...body };
      throw new Error(`unexpected ${method} ${route}`);
    },
    review: () => null,
    requireProject: () => {},
    stop: (msg) => { throw new Error(msg); },
    steps: [],
    web: null,
  });
  assert.equal(res.connector.mode, "paused");
  assert.deepEqual(
    seen.map(s => [s.method, s.route]),
    [["GET", "/connectors/c1"], ["POST", "/connectors/c1"]],
  );
});
