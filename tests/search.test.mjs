import { hosts } from "../build/plugin-registry.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BACKEND_OMISSIONS = {
  memory_search: new Set(["user_id", "attachments"]),
  memory_audit: new Set(["user_id"]),
};

for (const host of Object.keys(hosts)) {
  test(host + " uses the same search settings for automatic and manual recall", async () => {
    const lib = "../" + host + "/hooks/scripts/lib/";
    const { loadConfig } = await import(lib + "config.js");
    const { searchBody } = await import(lib + "recall.js");
    const { SEARCH_SCHEMA, searchInput } = await import(lib + "search.js");
    assert.ok(SEARCH_SCHEMA.properties.filters.description.includes('{"timestamp": {"gte":'));
    assert.ok(SEARCH_SCHEMA.properties.filters.description.includes("UNKNOWN"));
    assert.ok(SEARCH_SCHEMA.properties.budget);
    for (const [tier, track, expectedTier, expectedTrack] of [
      [undefined, undefined, "medium", "work"],
      ["heavy", "chat", "heavy", "chat"],
      ["fast", "other", "medium", "work"],
    ]) {
      const cfg = loadConfig({ HOME: "/dev/null", EVEROS_PLUGIN_TIER: tier, EVEROS_PLUGIN_TRACK: track });
      const body = searchBody("release plan", null, cfg.dataDir, { id: "team" }, cfg);
      assert.equal(body.tier, expectedTier);
      assert.equal(body.track, expectedTrack);
      assert.equal(body.project_id, "team");
      const scoped = searchBody("release plan", null, cfg.dataDir, null, { ...cfg, memory: "agent_memory" });
      assert.equal(scoped.track, expectedTrack);
      if (expectedTrack === "chat") {
        assert.equal(scoped.types, undefined);
        assert.equal(scoped.query, "release plan");
      } else {
        assert.equal(scoped.types.length, 5);
      }
      assert.deepEqual(searchInput({ query: "q" }, cfg).input, {
        query: "q", tier: expectedTier, track: expectedTrack,
      });
      const explicit = {
        query: "q",
        tier: "light",
        track: "chat",
        project_id: ["one", "two"],
        budget: { max_chars: 4000, max_ms: 5000 },
      };
      assert.deepEqual(searchInput(explicit, cfg).input, explicit);
      for (const bad of [
        { tier: "fast" },
        { track: "other" },
        { unknown_field: true },
        { budget: "bad" },
        { budget: [] },
        { budget: { max_char: 500 } },
        { budget: { max_ms: 0 } },
        { budget: { max_ms: 60001 } },
        { budget: { max_ms: true } },
        { budget: { max_chars: 1000001 } },
      ]) {
        assert.ok(searchInput({ query: "q", ...bad }, cfg).error);
      }
    }
  });
}

test("plugin tool schemas match tests/fixtures/mcp_tools.json input parameter keys", async () => {
  const spec = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tests/fixtures/mcp_tools.json"), "utf8"));
  const backendProps = new Map(
    spec.tools.map((tool) => [tool.name, new Set(Object.keys(tool.input_schema?.properties ?? {}))]),
  );

  const { SEARCH_SCHEMA } = await import("../claude-code/hooks/scripts/lib/search.js");
  const expectedSearch = [...backendProps.get("memory_search")]
    .filter((k) => !BACKEND_OMISSIONS.memory_search.has(k))
    .sort();
  assert.deepEqual(Object.keys(SEARCH_SCHEMA.properties).sort(), expectedSearch);

  const { NATIVE_TOOLS, NATIVE_TO_MCP } = await import("../opencode/hooks/scripts/lib/native-tools.js");
  const localOnly = new Set([
    "everos_project_init",
    "everos_connector",
    "everos_join",
    "everos_status",
    "everos_recording_settings",
    "everos_session_project",
    "everos_project_context",
  ]);
  const lifecycleOnly = new Set(["session_open", "session_append"]);
  const checkedMcp = new Set();
  for (const tool of NATIVE_TOOLS) {
    if (localOnly.has(tool.name)) continue;
    const mcpName = NATIVE_TO_MCP[tool.name];
    assert.ok(mcpName && backendProps.has(mcpName), `unmapped or unknown MCP tool for ${tool.name}: ${mcpName}`);
    checkedMcp.add(mcpName);
    if (mcpName === "push") {
      const props = spec.tools.find((t) => t.name === mcpName).input_schema.properties;
      for (const key of ["kind", "decision_stage", "stance"]) {
        const values = props[key].enum ?? props[key].anyOf.find((part) => part.enum).enum;
        assert.deepEqual(tool.parameters.properties[key]?.enum, values, key);
      }
    }
    const omit = BACKEND_OMISSIONS[mcpName] ?? new Set();
    const expected = [...backendProps.get(mcpName)].filter((k) => !omit.has(k)).sort();
    const actual = Object.keys(tool.parameters?.properties ?? {}).sort();
    assert.deepEqual(actual, expected, `${tool.name} (${mcpName}) input parameters drifted from tests/fixtures/mcp_tools.json`);
  }
  const expectedMcpTools = [...backendProps.keys()].filter((k) => !lifecycleOnly.has(k)).sort();
  assert.deepEqual([...checkedMcp].sort(), expectedMcpTools);
});
