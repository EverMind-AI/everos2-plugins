// Real host CLIs only. Every child uses an empty home and a local source.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = path.join(root, "scripts/install.mjs");

function sandbox(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "everos-setup-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home,
    CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1",
    GIT_CEILING_DIRECTORIES: home, LANG: "en_US.UTF-8",
  };
  const run = (bin, args, input) =>
    spawnSync(bin, args, { cwd: home, env, input, encoding: "utf8", timeout: 20000 });
  const installer = (status, ...args) => {
    const result = run(process.execPath, [script, ...args, "--timeout", "8", "--quiet"]);
    assert.equal(result.status, status, result.error?.message ?? result.stdout);
    return JSON.parse(result.stdout);
  };
  return { home, env, run, installer };
}

test("guided setup requires one host and a complete local package before calling a host", t => {
  const { installer, home, env } = sandbox(t);
  const pkg = path.join(home, ".agents/plugins");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "marketplace.json"), '{"name":"unrelated","plugins":[]}');
  for (const args of [
    [], ["--hosts", ""], ["--hosts", "codex,claude-code"], ["--hosts", "wrong"],
    ["--hosts", "codex", "--hosts", "codex"], ["--hosts", "codex", "--ref", "main"],
    ["--hosts", "codex", "--source", ""], ["--hosts", "codex", "--source", home],
    ["--hosts", "codex", "--source", "https://example.invalid/plugins"],
  ]) {
    assert.equal(installer(2, "prepare", ...args).ok, false);
  }
  assert.equal(fs.existsSync(env.CODEX_HOME), false);
  assert.equal(fs.existsSync(env.CLAUDE_CONFIG_DIR), false);
  env.PATH = home;
  assert.equal(installer(1, "prepare", "--hosts", "codex").hosts.codex.state, "cli_missing");
});

test("guided setup rejects mixed revisions before host launch and recognizes legacy engine packages", t => {
  const { home, env, installer } = sandbox(t);
  env.PATH = home;
  for (const host of ["codex", "claude-code"]) {
    const market = host === "codex" ? ".agents" : ".claude-plugin";
    const marker = host === "codex" ? ".codex-plugin" : ".claude-plugin";
    const dir = path.join(home, host);
    fs.cpSync(path.join(root, market), path.join(home, market), { recursive: true });
    fs.cpSync(path.join(root, host), dir, { recursive: true });
    const prepare = code => installer(code, "prepare", "--hosts", host, "--source", home);
    const file = path.join(dir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...pkg, version: "98.0.0" }));
    assert.match(prepare(2).error, /complete EverOS/);
    fs.writeFileSync(file, JSON.stringify(pkg));
    const embedded = path.join(dir, "hooks/scripts/lib/installation.js");
    fs.appendFileSync(embedded, '\nexport const loadedVersion = "98.0.0";\n');
    assert.match(prepare(2).error, /complete EverOS/);
    // Older archives stamped only the plugin manifest, before embedded versions.
    fs.rmSync(embedded);
    fs.writeFileSync(file, JSON.stringify({ ...pkg, version: "2.0.0-dev.0" }));
    fs.writeFileSync(path.join(dir, marker, "plugin.json"), '{"name":"everos","version":"2.0.0-0123456789ab"}');
    if (host === "claude-code") {
      const index = path.join(home, market, "marketplace.json");
      const json = JSON.parse(fs.readFileSync(index, "utf8"));
      json.plugins[0].version = "2.0.0-0123456789ab";
      fs.writeFileSync(index, JSON.stringify(json));
    }
    assert.equal(prepare(1).hosts[host].state, "cli_missing");
  }
});

test("a reviewed local source can detect stale same-number code without replacing it", async t => {
  const { compareInstallation } = await import("../scripts/install.mjs");
  const { home } = sandbox(t);
  const name = "claude-code";
  const expected = path.join(home, "source", name);
  const installed = path.join(home, "active");
  fs.cpSync(path.join(root, name), expected, { recursive: true });
  for (const rel of ["package.json", ".claude-plugin/plugin.json"]) {
    const file = path.join(expected, rel);
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...pkg, version: "2.0.0-dev.0" }));
  }
  fs.rmSync(path.join(expected, "hooks/scripts/lib/installation.js"));
  fs.cpSync(expected, installed, { recursive: true });
  const check = () => compareInstallation(name, expected, installed);
  assert.equal(check(), "match");
  const file = path.join(installed, "hooks/scripts/lib/automation.js");
  fs.appendFileSync(file, "\n// Different revision\n");
  assert.equal(check(), "different");
  assert.match(fs.readFileSync(file, "utf8"), /Different revision/);
  assert.equal(compareInstallation(name, expected, undefined), "unknown");
});

test("Codex prepares once, exposes status without hook trust and respects explicit disable", t => {
  const { home, env, run, installer } = sandbox(t);
  fs.mkdirSync(env.CODEX_HOME);
  const cli = run("codex", ["--disable", "remote_plugin", "plugin", "--help"]);
  if (cli.status !== 0) return t.skip("requires a local Codex CLI with plugin support");
  const check = () => installer(1, "check", "--hosts", "codex").hosts.codex;
  const prepare = (status = 0, ...args) => installer(status, "prepare", "--hosts", "codex", ...args).hosts.codex;
  assert.equal(check().state, "missing");
  const first = prepare();
  assert.equal(first.installed && first.enabled, true);
  assert.equal(first.hooksTrusted, false);
  assert.equal(first.state, "review_hooks");
  const cfg = path.join(env.CODEX_HOME, "config.toml");
  const text = fs.readFileSync(cfg, "utf8");
  assert.doesNotMatch(text, /trusted_hash/);
  assert.equal(check().state, "review_hooks");
  const second = prepare();
  assert.equal(second.state, first.state);
  assert.ok(second.steps.every(s => !/\b(add|remove|upgrade)\b/.test(s.command)));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "codex/.codex-plugin/plugin.json")));
  const bridge = path.join(env.CODEX_HOME, "plugins/cache/everos2/everos", manifest.version, "mcp.js");
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "everos_status", arguments: {} } };
  const response = run(process.execPath, [bridge], JSON.stringify(request) + "\n");
  assert.equal(response.status, 0, response.stderr);
  const info = JSON.parse(JSON.parse(response.stdout).result.content[0].text);
  assert.equal(info.plugin, "loaded");
  assert.equal(info.connection, "not_configured");
  assert.equal(fs.existsSync(path.join(home, ".config/everos2/client.json")), false);
  const other = path.join(home, "other-package");
  for (const dir of [".agents", "codex"]) {
    fs.cpSync(path.join(root, dir), path.join(other, dir), { recursive: true });
  }
  assert.equal(prepare(1, "--source", other).state, "source_conflict");
  assert.equal(fs.readFileSync(cfg, "utf8"), text);
  assert.match(text, /enabled = true/);
  const disabled = text.replace("enabled = true", "enabled = false");
  fs.writeFileSync(cfg, disabled);
  assert.equal(prepare(1).state, "disabled");
  assert.equal(fs.readFileSync(cfg, "utf8"), disabled);
});

test("Claude Code prepares only the selected assistant and does not re-enable it", t => {
  const { env, run, installer } = sandbox(t);
  if (run("claude", ["plugin", "--help"]).status !== 0) return t.skip("requires the Claude Code plugin CLI");
  const prepare = status => installer(status, "prepare", "--hosts", "claude-code").hosts["claude-code"];
  assert.equal(prepare(0).state, "enabled");
  assert.ok(prepare(0).steps.every(s => !/\b(add|install|uninstall|enable)\b/.test(s.command)));
  assert.equal(run("claude", ["plugin", "disable", "everos@everos2", "--scope", "user"]).status, 0);
  assert.equal(prepare(1).state, "disabled");
  assert.equal(fs.existsSync(env.CODEX_HOME), false);
});
