// Facts about where files sit and what the manifests point at: each of these
// has made a plugin install as "enabled" and then do nothing (1.x, measured).
// The same file runs in both plugins.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { root } from "./helpers/run-hook.js";

const isCodex = fs.existsSync(path.join(root, ".codex-plugin", "plugin.json"));
const read = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));

test("hooks.json sits under hooks/, every hook names a script that exists and declares a timeout in seconds", () => {
  assert.equal(fs.existsSync(path.join(root, "hooks.json")), false, "at the plugin root Codex never reads it");
  const events = Object.entries(read("hooks/hooks.json").hooks);
  assert.equal(read("hooks/hooks.json").hooks.UserPromptSubmit[0].hooks[0].timeout, 30, "full-history sync needs the extended prompt timeout");
  // Claude Code alone publishes claude.ai artifacts, kept as documents
  const own = isCodex ? [] : ["PostToolUse"];
  assert.deepEqual(events.map(([e]) => e).sort(), ["PreCompact", "PreToolUse", ...own, "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"].sort());
  for (const [event, matchers] of events) {
    for (const hook of matchers.flatMap((m) => m.hooks)) {
      assert.ok(Number.isInteger(hook.timeout) && hook.timeout > 0, `${event}: timeout`);
      assert.equal("timeout_sec" in hook, false, `${event}: timeout_sec is ignored for hooks`);
      assert.doesNotMatch(hook.command, /CODEX_PLUGIN_/, `${event}: Codex sets CLAUDE_PLUGIN_ROOT only`);
      // through the launcher, which finds node off PATH too (tests/node-launcher.test.js)
      const script = /^sh "\$\{CLAUDE_PLUGIN_ROOT(?::-\.)?\}\/hooks\/node\.sh" ([\w-]+\.js)$/.exec(hook.command)?.[1];
      assert.ok(script && fs.existsSync(path.join(root, "hooks/scripts", script)), `${event}: ${hook.command}`);
    }
  }
});

test("the upload switch guards the plugin's own MCP tools, named as the host names them", () => {
  // Measured: Claude Code 2.1.332 calls a plugin's MCP tool mcp__plugin_<plugin>_<server>__<tool>,
  // Codex 0.167 mcp__<server>__<tool>; both run PreToolUse on it and honour a deny.
  const [guard] = read("hooks/hooks.json").hooks.PreToolUse;
  const tool = `${isCodex ? "mcp__everos__" : "mcp__plugin_everos_everos__"}memory_search`;
  assert.match(tool, new RegExp(`^(?:${guard.matcher})$`));
  assert.doesNotMatch("mcp__other__memory_search", new RegExp(`^(?:${guard.matcher})$`));
  assert.match(guard.hooks[0].command, /tool-guard\.js/);
  assert.ok(read(".mcp.json").mcpServers.everos, "the server the matcher names");
});

test("the user commands are the host's own: commands/ in Claude Code, skills/ in Codex (join is an MCP tool, not a hook command)", () => {
  for (const name of ["off", "on", "personal", "status", "sync", "web"]) {
    const file = isCodex ? path.join("skills", name, "SKILL.md") : path.join("commands", `${name}.md`);
    const text = fs.readFileSync(path.join(root, file), "utf8");
    if (isCodex) assert.match(text, new RegExp(`^name: ${name}$`, "m"), file);
    else assert.match(text, /^disable-model-invocation: true$/m, `${file}: the model never runs it`);
    assert.match(text, /^description: ".+"$/m, `${file}: a quoted description (it holds punctuation)`);
    assert.match(text, /hook did not run/, `${file}: what the model says when the hook did not answer`);
  }
  assert.equal(fs.existsSync(path.join(root, isCodex ? "skills/join" : "commands/join.md")), false, "join is handled exclusively by everos_join MCP tool");
  assert.equal(fs.existsSync(path.join(root, isCodex ? "commands" : "skills/off")), false, "one way per host");
});

test("the plugin's MCP server is the bridge in this directory, with no key in it", () => {
  const raw = fs.readFileSync(path.join(root, ".mcp.json"), "utf8");
  const server = JSON.parse(raw).mcpServers.everos;
  // through hooks/node.sh, as the hooks are: a host started off the PATH node
  // is on still starts the memory tools
  assert.equal(server.command, "sh");
  assert.ok(server.args[0].endsWith("hooks/node.sh"));
  assert.equal(server.args[1], "../../mcp.js");
  assert.ok(fs.existsSync(path.join(root, "mcp.js")));
  assert.doesNotMatch(raw, /evk_|authorization|bearer/i);
  if (isCodex) {
    assert.equal(read(".codex-plugin/plugin.json").mcpServers, "./.mcp.json");
    // Codex hands an MCP server only the variables it is told to.
    assert.ok(server.env_vars.includes("EVEROS_AUTH__CLIENT_CONFIG"));
    for (const key of ["EVEROS_PLUGIN_LANG", "LC_ALL", "LC_MESSAGES", "LANG"]) {
      assert.ok(server.env_vars.includes(key), key);
    }
    // Measured on Codex 0.167: `${PLUGIN_ROOT}` is not expanded in a plugin's
    // .mcp.json (as cwd: "No such file or directory"; in args: node exits and
    // the handshake fails); a cwd of "." is the plugin root.
    assert.equal(server.cwd, ".");
    assert.deepEqual(server.args, ["./hooks/node.sh", "../../mcp.js"]);
  } else {
    assert.deepEqual(server.args, ["${CLAUDE_PLUGIN_ROOT}/hooks/node.sh", "../../mcp.js"]);
  }
});

test("the marketplace lists this plugin as everos in marketplace everos2, at the same version", () => {
  const marketplaceRoot = path.dirname(root);
  if (isCodex) {
    const m = JSON.parse(fs.readFileSync(path.join(marketplaceRoot, ".agents", "plugins", "marketplace.json"), "utf8"));
    assert.equal(m.name, "everos2");
    assert.deepEqual(m.plugins.map((p) => [p.name, p.source.path]), [["everos", "./codex"]]);
  } else {
    const m = JSON.parse(fs.readFileSync(path.join(marketplaceRoot, ".claude-plugin", "marketplace.json"), "utf8"));
    assert.equal(m.name, "everos2");
    assert.deepEqual(m.plugins.map((p) => [p.name, p.source, p.version]), [["everos", "./claude-code", read(".claude-plugin/plugin.json").version]]);
  }
});

test("the MCP adapter exposes exactly the capabilities of its own host", async () => {
  const { mcpClient } = await import("../hooks/scripts/lib/mcp-client.js");
  assert.deepEqual(Object.keys(mcpClient).sort(), isCodex ? ["chatReview", "context", "formatUpdatedInput", "guardHandoff", "inspectHooks", "projectDecline", "projectTool", "requiresExplicitWrite"] : ["context", "guardHandoff", "presentStatus"]);
  if (isCodex) {
    const original = { name: "everos_project_init", inputSchema: { properties: { action: { enum: ["link_local"] } } } };
    const schema = mcpClient.projectTool(original).inputSchema.properties;
    assert.deepEqual(schema.action.enum, ["link_local", "request_link_local"]);
    assert.equal(schema.preview.type, "string");
    assert.deepEqual(original.inputSchema.properties.action.enum, ["link_local"]);
    assert.equal(typeof mcpClient.projectDecline, "function");
    assert.equal(typeof mcpClient.inspectHooks, "function");
    assert.equal(mcpClient.requiresExplicitWrite, true);
    const input = { project_id: "test-project" };
    assert.deepEqual(mcpClient.formatUpdatedInput(input), { permissionDecision: "allow", updatedInput: input });
    return;
  }
  const result = { content: [{ type: "text", text: "Private action" }] };
  const status = { submitted: false };
  mcpClient.presentStatus(result, status);
  assert.deepEqual(result, { content: [{ type: "text", text: "Private action\n" + JSON.stringify(status) }] });
});

test("common files are byte-identical outside host adapters and settings", (t) => {
  const sibling = path.join(path.dirname(root), isCodex ? "claude-code" : "codex");
  if (!fs.existsSync(sibling)) return t.skip("sibling plugin not next to this one");
  assert.equal(fs.existsSync(path.join(root, "hooks/scripts/lib/handoff-window.js")), isCodex);
  const shared = [
    "mcp.js",
    "hooks/node.sh",
    "hooks/scripts/flush.js",
    "hooks/scripts/tool-guard.js",
    "tests/manifests.test.js",
    "tests/node-launcher.test.js",
    "tests/helpers/fake-engine.js",
    "tests/helpers/run-hook.js",
    "tests/helpers/personal.js",
    "tests/personal-commands.test.js",
    "tests/personal-session.test.js",
    "tests/personal-recall.test.js",
    "tests/personal-tools.test.js",
    "tests/personal-history.test.js",
    "tests/state.test.js",
    "skills/everos-manage/SKILL.md",
    "skills/handoff/SKILL.md",
    "skills/project-memory/SKILL.md",
    ...fs.readdirSync(path.join(root, "hooks/scripts/lib"))
      .filter((f) => !["constants.js", "transcript.js", "native-memory.js", "chat-review.js", "handoff-window.js", "new-chat.js", "mcp-client.js"].includes(f))
      .map((f) => `hooks/scripts/lib/${f}`),
  ];
  for (const file of shared) {
    assert.equal(fs.readFileSync(path.join(root, file), "utf8"), fs.readFileSync(path.join(sibling, file), "utf8"), file);
  }
  const strip = (p) => fs.readFileSync(p, "utf8").replace(/^export const (?:AGENT_NAME|COMMAND_PREFIX|SESSION_CONTROLS|HOST_REVIEW|BUILTIN_BROWSER) = .*$/gm, "");
  assert.equal(strip(path.join(root, "hooks/scripts/lib/constants.js")), strip(path.join(sibling, "hooks/scripts/lib/constants.js")));
});
