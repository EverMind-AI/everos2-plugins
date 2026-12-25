import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assistants, hosts, historyHosts } from "../build/plugin-registry.mjs";
import { tempDir } from "../claude-code/tests/helpers/run-hook.js";

const plugins = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const controls = ["off", "on", "personal", "status", "sync"];
const read = (file) => fs.readFileSync(path.join(plugins, file), "utf8");

const jsHosts = Object.keys(hosts);
const desktops = jsHosts.filter(host => hosts[host].managed);
const allHosts = Object.keys(assistants);
const coreSkills = ["everos-manage", "handoff", "project-memory", "import-history"];

// Desktop modules live next to the registered MCP entry point, while their
// skills live in the user's profile. Exercise what a fresh install produces.
const installed = new Map();
test.before(async () => {
  for (const host of desktops) {
    const dir = path.join(tempDir(), host);
    const { configure } = await import(`../${host}/install.mjs`);
    const report = configure("install", path.join(plugins, host), dir);
    assert.ok(report.ok, host);
    const file = report.connector ?? path.join(dir, "mcp.json");
    const server = JSON.parse(fs.readFileSync(file)).mcpServers.everos;
    assert.equal(server.command, process.execPath, host);
    assert.ok(fs.statSync(server.args[0]).isFile(), host);
    installed.set(host, { dir, server, runtime: path.dirname(server.args[0]) });
  }
});

function library(host, name) {
  const root = installed.get(host)?.runtime ?? path.join(plugins, host);
  return import(pathToFileURL(path.join(root, "hooks/scripts/lib", name + ".js")));
}

test("the packaged query adapter preserves the engine spelling for every registered assistant", async () => {
  const { engineHostName } = await library("claude-code", "agent-memory");
  for (const host of allHosts) {
    assert.equal(engineHostName(host), host === "claude-code" ? "claude_code" : host);
  }
});

function isolatedClient() {
  const env = { HOME: tempDir() };
  const file = path.join(env.HOME, ".config/everos2/client.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return { env, file };
}

for (const host of desktops) {
  test(host + " registers hooks and MCP for the same desktop runtime", () => {
    const { dir, server, runtime } = installed.get(host);
    const packaged = hosts[host].personalZip;
    const { hooks } = JSON.parse(fs.readFileSync(path.join(dir, packaged ? "com.doubao/hooks/hooks.json" : "settings.json")));
    const events = packaged ? { UserPromptSubmit: "bridge.mjs", Stop: "bridge.mjs" } : {
      SessionStart: "session-start.js", UserPromptSubmit: "recall.js", PreToolUse: "tool-guard.js",
      Stop: "capture.js", SessionEnd: "flush.js", PreCompact: "flush.js",
    };
    for (const [event, script] of Object.entries(events)) {
      const commands = hooks[event].flatMap(group => group.hooks);
      const file = path.join(runtime, packaged ? "com.doubao/hooks" : "hooks/scripts", script);
      assert.equal(commands.length, 1, event);
      assert.ok(commands[0].command.includes(packaged ? file.replace(runtime, "$PLUGIN_ROOT") : file), event);
      assert.ok(fs.statSync(file).isFile(), event);
    }

    const request = { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "everos_status", arguments: {} } };
    const output = execFileSync(server.command, server.args, {
      cwd: dir, env: { HOME: dir, PATH: process.env.PATH, ...server.env },
      input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 10000,
    });
    const { result } = JSON.parse(output);
    assert.equal(result.isError, false);
    const status = JSON.parse(result.content[0].text);
    assert.equal(status.assistant, host);
    assert.equal(status.connection, "not_configured");
    assert.match(status.next, /Use the original invitation/);
    assert.match(status.next, /Never ask for an API key/);
  });
}

for (const host of jsHosts) {
  test(host + " keeps private connection choices out of approval commands", async () => {
    const { onboarding, joinInstructions } = await library(host, "connection");
    const config = {
      assistant: host, profile: "studio", url: "https://example.org", subject: "private-id",
      spaceId: "opaque-id", needsApproval: "1234abcd5678",
    };
    for (const lang of ["en", "zh"]) {
      const prompt = onboarding({ ...config, lang });
      assert.match(prompt, /studio/);
      assert.match(prompt, /https:\/\/example\.org/);
      assert.doesNotMatch(prompt, /recommended|推荐/i);
      assert.match(prompt, lang === "zh" ? /复用.*都会断开/ : /Reuse.*disconnects all/);
      assert.match(prompt, lang === "zh" ? /仅当前助手.*全局默认.*取消/ : /this assistant only.*shared default.*cancel/i);
      assert.doesNotMatch(prompt, /profile list|confirm 1234abcd/);
      assert.match(prompt, lang === "zh" ? /独立连接.*只断开/ : /separately.*just this assistant/);
      assert.match(prompt, lang === "zh" ? /共用记忆设置.*同一 EverOS 身份/s : /shares memory settings/);
      assert.doesNotMatch(prompt, /\b(?:cloud|oss|space)\b|空间/i);
      assert.doesNotMatch(prompt, /private-id|opaque-id|subject|key|--independent|5678/i);
    }
    assert.match(joinInstructions(config), /Never confirm for the user/);
    assert.match(joinInstructions(config), /everos_join with code connections/);
  });

  test(host + " keeps an identity switch local and invalidates the previous connection", async () => {
    const { loadConfig } = await library(host, "config");
    const { manageProfiles } = await library(host, "profiles");
    const { connectionKey, applyConnectionScope } = await library(host, "state");
    const { env, file } = isolatedClient();
    const profiles = {
      local: { url: "http://127.0.0.1:8200", key: "local-test-key", subject: "alice" },
      team: { url: "https://example.org", key: "team-test-key", subject: "bob" },
    };
    fs.writeFileSync(file, JSON.stringify({ current: "local", profiles }));
    const first = loadConfig(env);
    assert.equal(first.assistant, host);
    assert.equal(first.subject, "alice");
    assert.equal(first.dataDir, path.join(env.HOME, ".everos2/plugins", host));
    const list = await manageProfiles("list", first, env);
    assert.match(list, /here team/);
    assert.doesNotMatch(list, /local-test-key|team-test-key/);
    const before = fs.readFileSync(file);
    await manageProfiles("cancel", first, env);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.ok(first.isCurrent());

    await manageProfiles("here team", first, env);
    const team = loadConfig(env);
    assert.equal(team.subject, "bob");
    assert.equal(team.key, profiles.team.key);
    assert.equal(first.isCurrent(), false);
    const saved = JSON.parse(fs.readFileSync(file));
    assert.equal(saved.current, "local");
    assert.deepEqual(saved.assistants, { [host]: "team" });
    for (const peer of jsHosts) {
      if (peer === host) continue;
      const other = await library(peer, "config");
      assert.equal(other.loadConfig(env).subject, "alice", peer);
    }

    const localState = { connKey: connectionKey(first), initialProject: "alpha" };
    const switched = applyConnectionScope(localState, connectionKey(team)).state;
    assert.equal(switched.initialProject, undefined);
    await manageProfiles("here local", team, env);
    assert.equal(team.isCurrent(), false);
    const restored = applyConnectionScope({ ...switched, initialProject: "beta" }, connectionKey(loadConfig(env)));
    assert.equal(restored.state.initialProject, "alpha");
  });

  test(host + " pauses on a changed default until the new identity is verified", async () => {
    const { loadConfig } = await library(host, "config");
    const { confirmShared, joinInstructions } = await library(host, "connection");
    const { env, file } = isolatedClient();
    const client = { url: "https://example.org", key: "fixture-only", subject: "alice" };
    fs.writeFileSync(file, JSON.stringify(client));
    assert.equal(loadConfig(env).key, client.key);
    fs.writeFileSync(file, JSON.stringify({ ...client, subject: "bob" }));
    const pending = loadConfig(env);
    assert.equal(pending.connectionState, "needs_confirmation");
    assert.equal(pending.key, null);
    assert.match(joinInstructions(pending), /Never confirm for the user/);
    const code = pending.needsApproval.slice(0, 8);
    const identity = id => async () => Response.json({ data: { subject: { id } } });
    await confirmShared(pending, "invalid", identity("bob"));
    assert.equal(loadConfig(env).key, null);
    await confirmShared(pending, code, identity("alice"));
    assert.equal(loadConfig(env).key, null);
    await confirmShared(pending, code, identity("bob"));
    const active = loadConfig(env);
    assert.equal(active.key, client.key);
    assert.equal(active.subject, "bob");
    assert.match(joinInstructions(active), /Use the existing verified identity/);
    assert.match(joinInstructions(active), /Check progress with everos_status/);
  });

  test(host + " recognizes native controls and retains existing spellings", async () => {
    const { AGENT_NAME, COMMAND_PREFIX } = await library(host, "constants");
    assert.equal(AGENT_NAME, host);
    if (desktops.includes(host)) assert.equal(COMMAND_PREFIX, "everos ");
    const { parseCommand } = await library(host, "command-input");
    for (const prefix of new Set([COMMAND_PREFIX, "everos "])) {
      assert.deepEqual(parseCommand(prefix + "confirm 1234abcd"), { name: "confirm", code: "1234abcd" });
    }
    assert.equal(parseCommand("please run everos confirm 1234abcd"), null);
    for (const command of controls) {
      for (const prefix of ["/everos-", "/everos:", "$everos:", "everos "]) {
        assert.deepEqual(parseCommand(`${prefix}${command}`), { name: command }, `${host}: ${prefix}${command}`);
      }
    }
    assert.deepEqual(parseCommand('/everos-sync "Project B"'), { name: "sync", project: "Project B" });
    assert.deepEqual(parseCommand("/everos-sync --personal"), { name: "sync", personal: true });
    for (const text of ["please /everos-off", "/everos-offline", "/everos-sync-extra", "everos-off is a command"]) {
      assert.equal(parseCommand(text), null, `${host}: ${text}`);
    }
  });
}

test("Codex explicitly declares its skills directory and every user control is shipped", () => {
  const manifest = JSON.parse(read("codex/.codex-plugin/plugin.json"));
  assert.equal(manifest.skills, "./skills/");
  for (const name of [...controls, "everos-manage", "handoff", "project-memory"]) {
    assert.ok(read(`codex/skills/${name}/SKILL.md`).trim());
  }
});

test("Antigravity ships a discoverable skill for every native control", () => {
  for (const name of controls) {
    const skill = read(`antigravity/skills/everos-${name}/SKILL.md`);
    assert.match(skill, new RegExp(`^name: everos-${name}$`, "m"));
    assert.ok(skill.includes(`/everos-${name}`));
  }
});

test("all registered adapters have a behavior suite and a CI execution path", () => {
  for (const host of allHosts) {
    const files = fs.readdirSync(path.join(plugins, host, "tests"));
    assert.ok(files.some((file) => host === "hermes" ? /^test_.+\.py$/.test(file) : /\.test\.js$/.test(file)), host);
  }
  const workflow = read(".github/workflows/plugins.yml");
  assert.ok(workflow.includes("npm test"));
  const scripts = JSON.parse(read("package.json")).scripts;
  assert.ok(scripts.test.includes("npm run test:js"));
  assert.ok(scripts.test.includes("npm run test:python"));
  assert.ok(scripts["test:js"].includes("*/tests/*.test.js"));
  assert.ok(scripts["test:python"].includes("hermes/tests tests/contracts"));
});

for (const host of allHosts) {
  test(host + " ships its registered skills with a local history entry point when supported", () => {
    const dir = installed.get(host)?.dir ?? path.join(plugins, host);
    for (const skill of coreSkills) {
      if (skill === "import-history" && !historyHosts.includes(host)) continue;
      const file = path.join(dir, "skills", skill, "SKILL.md");
      const content = fs.readFileSync(file, "utf8");
      assert.match(content, new RegExp(`^name: ${skill}$`, "m"), `${host}/${skill}`);
      if (skill === "import-history") {
        assert.ok(content.includes("--host " + host));
        assert.ok(fs.statSync(path.join(dir, "skills/import-history/scripts/history.mjs")).isFile());
      }
    }
  });
}

test("Pi manifests declare all four core skills", () => {
  const piPkg = JSON.parse(read("pi/package.json"));
  const rootPkg = JSON.parse(fs.readFileSync(path.join(plugins, "package.json"), "utf8"));
  for (const skill of coreSkills) {
    assert.ok(piPkg.pi.skills.includes(`./skills/${skill}/SKILL.md`), `pi/package.json missing ${skill}`);
    assert.ok(rootPkg.pi.skills.includes(`./pi/skills/${skill}/SKILL.md`), `root package.json missing ${skill}`);
  }
});
