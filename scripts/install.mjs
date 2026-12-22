#!/usr/bin/env node
/**
 * Install, update, uninstall or check the EverOS plugins in Claude Code and Codex.
 * One file, Node 20+, no dependencies: it can be copied and run on its own
 * (then pass --source).
 *
 *   node install.mjs <prepare|install|update|uninstall|check> [options]
 *
 *   --hosts <list>   claude-code,codex or explicit workbuddy,qwenwork (default: each of the two whose CLI is on PATH)
 *   --source <src>   a local plugin package (default: the directory above this
 *                    script), or a plugin distribution git URL or GitHub
 *                    owner/repo with the same manifests and hosts at its root
 *   --ref <ref>      branch or tag, git sources only (default: the remote's HEAD)
 *   --timeout <s>    limit for each host command, in seconds (default 120)
 *   --quiet          no progress on stderr
 *
 * stdout carries exactly one JSON line, the result:
 *   {"command", "ok", "source": {"kind": "local"|"git", "value", "ref"} | null,
 *    "hosts": {"claude-code": {"ok", "installed", "enabled", "marketplace",
 *              "steps": [{"command", "ok", "timedOut"?}], "error"?, "skipped"?},
 *              "codex": {..., "hooksTrusted"}}}
 * A host whose CLI is not on PATH is reported with "skipped": "not on PATH"; it
 * fails the run only when named in --hosts. On a usage error stdout is
 * {"ok": false, "error"} and the exit status 2.
 *
 * Exit status: 0 done (for check: every host installed, enabled and, for Codex,
 * its hooks trusted); 1 a host failed or, for check, is not ready; 2 bad usage.
 *
 * Every command is safe to repeat. Host commands run with stdin closed, git
 * told not to prompt (GIT_TERMINAL_PROMPT=0, ssh BatchMode), and each is killed
 * with what it started after --timeout: a host that waits on a login, a
 * credential or the network fails that step instead of hanging the caller.
 * Codex commands run with its remote_plugin feature off for that call only:
 * with it on, `codex plugin list` of a signed-in account fetches the remote
 * plugin catalogue and was measured waiting on it with no time limit.
 *
 * What each command does, per host (marketplace everos2, plugin everos):
 *   prepare    after installation consent, add a missing plugin from a reviewed
 *              local package to ONE named host. Never replace a marketplace,
 *              re-enable a plugin, update a plugin or grant Codex hook trust.
 *              Success means installed and enabled. Check hooks separately.
 *   install    add the marketplace (replaced when it points elsewhere), install
 *              and enable the plugin; Codex: trust its hooks.
 *   update     install, then refresh a git marketplace and copy the plugin again
 *              (the version string does not change between commits, so the host
 *              would otherwise keep its copy); Codex: trust the hooks again.
 *   uninstall  remove the plugin and the marketplace. Codex keeps the hook trust
 *              entries in config.toml.
 *   check      write nothing; report what is installed.
 * Claude Code is acted on at user scope. CLAUDE_CONFIG_DIR and CODEX_HOME are
 * honoured, as by the hosts themselves.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const MARKETPLACE = "everos2";
const PLUGIN = "everos@everos2";
const DESKTOP_HOSTS = ["workbuddy", "qwenwork"];
const HOSTS = ["claude-code", "codex"];
const BINS = { "claude-code": "claude", codex: "codex" };
const COMMANDS = ["prepare", "install", "update", "uninstall", "check"];
// clients/plugins in a checkout, or a copy of it (the desktop app ships one)
const pluginsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const env = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
};

function usage(message) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) usage(`command must be one of ${COMMANDS.join(", ")}`);
  const options = { command, hosts: null, source: null, ref: null, timeoutMs: 120000, quiet: false };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = () => rest[++i] ?? usage(`${flag} needs a value`);
    if (flag === "--hosts") options.hosts = value().split(",").map((h) => h.trim()).filter(Boolean);
    else if (flag === "--source") options.source = value();
    else if (flag === "--ref") options.ref = value();
    else if (flag === "--timeout") options.timeoutMs = Number(value()) * 1000;
    else if (flag === "--quiet") options.quiet = true;
    else usage(`unknown option ${flag}`);
  }
  for (const host of options.hosts ?? []) {
    if (DESKTOP_HOSTS.includes(host) && command !== "prepare") continue;
    if (!HOSTS.includes(host)) usage(`unknown host ${host}`);
  }
  if (!(options.timeoutMs > 0)) usage("--timeout must be a positive number of seconds");
  if (command === "prepare") {
    if (options.hosts?.length !== 1 || rest.filter(f => f === "--hosts").length !== 1 ||
        rest[rest.indexOf("--hosts") + 1] !== options.hosts[0])
      usage("prepare requires --hosts codex or --hosts claude-code");
    if (options.ref !== null || rest.filter(f => f === "--source").length > 1 ||
        (options.source !== null && (!options.source.trim() || isGitSource(options.source))))
      usage("prepare accepts only a reviewed local plugin directory");
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs > 2147483647)
      usage("--timeout must fit the host timer limit");
  }
  return options;
}

const isGitSource = (value) =>
  /^(https?|ssh|git|file):\/\//.test(value) ||
  /^[\w.-]+@[\w.-]+:/.test(value) ||
  (/^[\w.-]+\/[\w.-]+$/.test(value) && !fs.existsSync(value));

function resolveSource({ source, ref, command, hosts }) {
  if (command === "prepare") {
    const local = { kind: "local", value: path.resolve(source ?? pluginsDir), ref: null };
    validatePackage(local, hosts[0]);
    return local;
  }
  if (source && isGitSource(source)) return { kind: "git", value: source, ref };
  if (ref) usage("--ref applies to git sources only");
  const dir = path.resolve(source ?? pluginsDir);
  const manifests = [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"];
  if (!manifests.some((m) => fs.existsSync(path.join(dir, m)))) {
    usage(`${dir} holds no marketplace manifest; pass --source <directory or git URL>`);
  }
  return { kind: "local", value: dir, ref: null };
}

// A marketplace add can replace another marketplace with the same name.
// Validate the selected host in the standalone plugin package first.
function validatePackage(source, name) {
  const codex = name === "codex";
  const manifest = codex ? ".agents/plugins/marketplace.json" : ".claude-plugin/marketplace.json";
  try {
    const market = JSON.parse(fs.readFileSync(path.join(source.value, manifest), "utf8"));
    const { name: plugin, source: location } = market.plugins[0];
    const dir = codex ? location.path : location;
    if (market.name === MARKETPLACE && market.plugins.length === 1 && plugin === "everos" &&
        (!codex || location.source === "local") && dir === `./${name}`) {
      const file = path.join(source.value, dir, codex ? ".codex-plugin" : ".claude-plugin", "plugin.json");
      if (JSON.parse(fs.readFileSync(file, "utf8")).name === plugin) return;
    }
  } catch { /* The package is incomplete. Do not run the host. */ }
  usage("Select a complete EverOS 2.0 plugin package for this assistant.");
}

const onPath = (bin) => spawnSync(bin, ["--version"], { stdio: "ignore", timeout: 15000 }).status === 0;

// Its own process group, so that a timeout also kills what the command started
// (git, a shell wrapper) instead of waiting for them to close the pipes.
function spawnGroup(bin, args, stdin) {
  const child = spawn(bin, args, { stdio: [stdin, "pipe", "pipe"], env, detached: true });
  const killGroup = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  return { child, killGroup };
}

function run(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    const { child, killGroup } = spawnGroup(bin, args, "ignore");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      killGroup();
      resolve({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: error.message, timedOut: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: false });
    });
  });
}

// Claude Code prints its JSON as the last line; Codex prints one indented object.
function parseJson(text) {
  const trimmed = text.trim();
  for (const candidate of [trimmed, trimmed.split("\n").at(-1)]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next form
    }
  }
  return null;
}

/**
 * Trust (or, with check, only look at) the hooks of a Codex plugin, as Codex's
 * /hooks screen does: through `codex app-server` (JSON-RPC on stdio, no model
 * call), `hooks/list`, then one `config/batchWrite` of
 * `hooks.state."<key>".trusted_hash = <currentHash>` for each hook that is
 * untrusted or modified. Codex writes config.toml itself (and, since 0.167,
 * pins the trust to the plugin's content hash too, so every update needs this
 * again). Resolves {ok, trusted: [event...], already: [event...], error?};
 * never rejects.
 */
export function trustCodexHooks({ pluginId = PLUGIN, check = false, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const { child: server, killGroup } = spawnGroup("codex", ["--disable", "remote_plugin", "app-server"], "pipe");
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(cap);
      server.stdin.end();
      killGroup();
      resolve(outcome);
    };
    const fail = (error) => finish({ ok: false, trusted: [], already: [], error });
    const cap = setTimeout(() => fail(`codex app-server did not answer within ${timeoutMs / 1000}s`), timeoutMs);
    server.on("error", (error) => fail(`cannot start codex app-server: ${error.message}`));
    server.on("close", () => fail("codex app-server exited"));
    server.stdin.on("error", () => {});
    server.stderr.resume();

    const waiting = new Map();
    readline.createInterface({ input: server.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    });
    let nextId = 1;
    const ask = async (method, params) => {
      const id = nextId++;
      const answer = await new Promise((done) => {
        waiting.set(id, done);
        server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
      if (answer.error) throw new Error(`${method}: ${answer.error.message ?? JSON.stringify(answer.error)}`);
      return answer.result;
    };
    const pluginHooks = async () => {
      const listed = await ask("hooks/list", { cwds: [os.homedir()] });
      return listed.data.flatMap((entry) => entry.hooks).filter((hook) => hook.pluginId === pluginId);
    };

    (async () => {
      await ask("initialize", { clientInfo: { name: "everos-plugin-install", version: "1" }, capabilities: {} });
      server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
      const hooks = await pluginHooks();
      if (hooks.length === 0) return fail(`no hooks of ${pluginId}: is the plugin installed and enabled?`);
      const pending = hooks.filter((hook) => hook.trustStatus === "untrusted" || hook.trustStatus === "modified");
      if (pending.length && !check) {
        const value = Object.fromEntries(pending.map((hook) => [hook.key, { trusted_hash: hook.currentHash }]));
        await ask("config/batchWrite", { edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert", value }] });
      }
      const after = check ? hooks : await pluginHooks();
      const untrusted = after.filter((hook) => hook.trustStatus !== "trusted" && hook.trustStatus !== "managed");
      if (untrusted.length) {
        return fail(`not trusted: ${untrusted.map((h) => `${h.eventName}=${h.trustStatus}`).join(", ")}`);
      }
      finish({
        ok: true,
        trusted: check ? [] : pending.map((hook) => hook.eventName),
        already: hooks.filter((hook) => !pending.includes(hook)).map((hook) => hook.eventName),
      });
    })().catch((error) => fail(error.message));
  });
}

class StepError extends Error {}

async function prepare(report, source, read, register, install) {
  if (!report.marketplace && !report.installed) {
    await register();
    await read();
  }
  const { marketplace } = report;
  if (!["local", "directory"].includes(marketplace?.source) || !marketplace.value ||
      !fs.existsSync(marketplace.value) || fs.realpathSync(marketplace.value) !== fs.realpathSync(source.value)) {
    report.state = "source_conflict";
    throw new StepError("Cannot verify this EverOS 2.0 source. Keep the registered source and review it with the user.");
  }
  if (!report.installed) {
    await install();
    await read();
  }
  report.ok = report.installed && report.enabled;
}

function installationState(report) {
  if (report.state) return report.state;
  if (report.skipped) return "cli_missing";
  if (report.error) return "check_failed";
  if (!report.installed) return "missing";
  if (!report.enabled) return "disabled";
  if (report.hooksTrusted === false) return "review_hooks";
  return "enabled";
}

function makeHost(name, options) {
  const report = { ok: false, installed: false, enabled: false, marketplace: null, steps: [] };
  const log = (line) => options.quiet || process.stderr.write(`${name}: ${line}\n`);
  // A read is logged only when it fails; a change always.
  async function step(bin, args, { read = false } = {}) {
    const shown = `${bin} ${args.join(" ")}`;
    const result = await run(bin, args, options.timeoutMs);
    const ok = result.code === 0;
    report.steps.push({ command: shown, ok, ...(result.timedOut ? { timedOut: true } : {}) });
    if (result.timedOut) {
      log(`${shown}: timed out after ${options.timeoutMs / 1000}s`);
      throw new StepError(`${shown} timed out after ${options.timeoutMs / 1000}s`);
    }
    if (!read || !ok) log(`${shown}: ${ok ? "ok" : `exit ${result.code}`}`);
    if (!ok) {
      const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-3).join(" ");
      throw new StepError(`${shown} failed: ${detail}`);
    }
    return parseJson(result.stdout);
  }
  return { report, log, step, timeoutMs: options.timeoutMs };
}

async function claudeCode(host, command, source) {
  const { report, step } = host;
  const claude = (...args) => step("claude", ["plugin", ...args]);
  const look = (...args) => step("claude", ["plugin", ...args], { read: true });

  const state = async () => {
    const markets = await look("marketplace", "list", "--json");
    if (!Array.isArray(markets)) throw new StepError("Could not read the Claude Code marketplaces.");
    const market = markets.find((m) => m.name === MARKETPLACE) ?? null;
    const plugins = await look("list", "--json");
    if (!Array.isArray(plugins)) throw new StepError("Could not read the Claude Code plugins.");
    const plugin = plugins.find((p) => p.id === PLUGIN && p.scope === "user") ?? null;
    report.marketplace = market && {
      source: market.source,
      value: market.url ?? market.path ?? market.repo,
      ref: market.ref ?? null,
    };
    report.installed = Boolean(plugin);
    report.enabled = Boolean(plugin?.enabled);
    if (command === "prepare" && plugins.some(p => p.id === PLUGIN && p.scope !== "user")) {
      report.state = "source_conflict";
      throw new StepError("EverOS is already configured at another scope. Review it in Claude Code.");
    }
    return { market, plugin };
  };
  const pointsAtSource = (market) => {
    if (source.kind === "local") return market.source === "directory" && path.resolve(market.path ?? "") === source.value;
    // owner/repo is listed as a github source
    const where = market.source === "github" ? market.repo : market.source === "git" ? market.url : null;
    return where === source.value && (market.ref ?? null) === (source.ref ?? null);
  };

  let { market, plugin } = await state();
  if (command === "prepare") {
    return prepare(report, source, state,
      () => claude("marketplace", "add", source.value, "--json"),
      () => claude("install", PLUGIN, "--scope", "user", "--json"));
  }
  if (command === "check") {
    report.ok = report.installed && report.enabled;
    return;
  }
  if (command === "uninstall") {
    if (plugin) await claude("uninstall", PLUGIN, "--scope", "user", "--json");
    if (market) await claude("marketplace", "remove", MARKETPLACE, "--json");
    await state();
    report.ok = !report.installed && !report.marketplace;
    return;
  }
  if (market && !pointsAtSource(market)) {
    await claude("marketplace", "remove", MARKETPLACE, "--json");
    market = null;
  }
  if (!market) {
    const target = source.kind === "git" && source.ref ? `${source.value}#${source.ref}` : source.value;
    const sparse = source.kind === "git"
      ? ["--sparse", ".claude-plugin", "claude-code"]
      : [];
    await claude("marketplace", "add", target, ...sparse, "--json");
  } else if (command === "update" && source.kind === "git") {
    await claude("marketplace", "update", MARKETPLACE, "--json");
  }
  ({ plugin } = await state());
  if (plugin && command === "update") {
    await claude("uninstall", PLUGIN, "--scope", "user", "--keep-data", "--json");
    plugin = null;
  }
  if (!plugin) await claude("install", PLUGIN, "--scope", "user", "--json");
  else if (!plugin.enabled) await claude("enable", PLUGIN, "--scope", "user");
  await state();
  report.ok = report.installed && report.enabled;
}

async function codex(host, command, source) {
  const { report, step } = host;
  // Off for this call only: nothing is written to config.toml.
  const cx = (args, opts) => step("codex", ["--disable", "remote_plugin", "plugin", ...args], opts);
  const trust = async (check) => {
    const shown = `codex app-server: ${check ? "check" : "trust"} the hooks of ${PLUGIN}`;
    const outcome = await trustCodexHooks({ pluginId: PLUGIN, check, timeoutMs: host.timeoutMs });
    if (check && !outcome.ok && !outcome.error?.startsWith("not trusted:")) report.state = "hooks_unknown";
    report.steps.push({ command: shown, ok: outcome.ok });
    report.hooksTrusted = outcome.ok;
    if (!check || !outcome.ok) host.log(`${shown}: ${outcome.ok ? "ok" : outcome.error}`);
    if (!outcome.ok && !check) throw new StepError(`${shown} failed: ${outcome.error}`);
  };

  const state = async () => {
    const markets = (await cx(["marketplace", "list", "--json"], { read: true }))?.marketplaces;
    if (!Array.isArray(markets)) throw new StepError("Could not read the Codex marketplaces.");
    const market = markets.find((m) => m.name === MARKETPLACE) ?? null;
    let plugin = null;
    if (market || command === "prepare" || command === "check") {
      const filter = market ? ["--marketplace", MARKETPLACE] : [];
      const listed = await cx(["list", ...filter, "--json"], { read: true });
      if (!Array.isArray(listed?.installed)) throw new StepError("Could not read the Codex plugins.");
      plugin = listed.installed.find((p) => p.pluginId === PLUGIN) ?? null;
    }
    report.marketplace = market && {
      source: market.marketplaceSource?.sourceType,
      value: market.marketplaceSource?.source,
    };
    report.installed = Boolean(plugin);
    report.enabled = Boolean(plugin?.enabled);
    return { market, plugin };
  };

  let { market, plugin } = await state();
  if (command === "prepare") {
    await prepare(report, source, state,
      () => cx(["marketplace", "add", source.value, "--json"]),
      () => cx(["add", PLUGIN, "--json"]));
  }
  if (command === "check" || command === "prepare") {
    report.hooksTrusted = false;
    if (report.enabled) await trust(true);
    report.ok = report.installed && report.enabled && (command === "prepare" || report.hooksTrusted);
    return;
  }
  if (command === "uninstall") {
    if (plugin) await cx(["remove", PLUGIN, "--json"]);
    if (market) await cx(["marketplace", "remove", MARKETPLACE]);
    await state();
    report.ok = !report.installed && !report.marketplace;
    return;
  }
  // `marketplace add` is a no-op for the same source and replaces another one.
  const ref = source.kind === "git" && source.ref ? ["--ref", source.ref] : [];
  const sparse = source.kind === "git"
    ? ["--sparse", ".agents", "--sparse", "codex"]
    : [];
  const added = await cx(["marketplace", "add", source.value, ...ref, ...sparse, "--json"]);
  if (command === "update" && source.kind === "git" && added?.alreadyAdded) {
    await cx(["marketplace", "upgrade", MARKETPLACE]);
  }
  // A replaced marketplace leaves the copy taken from the old one in the cache.
  const replaced = Boolean(market) && added?.alreadyAdded === false;
  ({ plugin } = await state());
  if (!plugin || !plugin.enabled || replaced || command === "update") await cx(["add", PLUGIN, "--json"]);
  await state();
  if (report.installed) await trust(false);
  report.ok = report.installed && report.enabled && report.hooksTrusted;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const needsSource = ["prepare", "install", "update"].includes(options.command);
  const source = needsSource || options.source ? resolveSource(options) : null;
  const result = { command: options.command, ok: true, source, hosts: {} };
  let ran = 0;
  for (const name of options.hosts ?? HOSTS) {
    const host = makeHost(name, options);
    result.hosts[name] = host.report;
    if (DESKTOP_HOSTS.includes(name)) {
      ran++;
      try {
        if (source?.kind === "git") throw new Error("Use a local checkout or the engine bundle for desktop hosts.");
        const dir = source?.value ?? pluginsDir;
        const root = fs.existsSync(path.join(dir, "clients/plugins", name)) ? path.join(dir, "clients/plugins") : dir;
        const { configure } = await import(`../${name}/install.mjs`);
        Object.assign(host.report, configure(options.command, name === "workbuddy" ? path.join(root, name) : root));
      } catch (error) {
        host.report.error = error.message;
        host.report.ok = false;
      }
      host.report.state = installationState(host.report);
      if (!host.report.ok) result.ok = false;
      continue;
    }
    if (!onPath(BINS[name])) {
      host.report.skipped = "not on PATH";
      host.report.state = installationState(host.report);
      host.log(`${BINS[name]} is not on PATH, skipped`);
      if (options.hosts) result.ok = false;
      continue;
    }
    ran++;
    try {
      await (name === "codex" ? codex : claudeCode)(host, options.command, source);
    } catch (error) {
      if (!(error instanceof StepError)) throw error;
      host.report.error = error.message;
      host.report.ok = false;
    }
    if (options.command === "prepare" || options.command === "check") {
      host.report.state = installationState(host.report);
    }
    if (!host.report.ok) result.ok = false;
  }
  if (ran === 0 && options.command !== "uninstall") result.ok = false;
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
