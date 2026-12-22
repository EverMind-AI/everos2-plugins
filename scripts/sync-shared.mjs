#!/usr/bin/env node
/** Compare standalone adapters. Only --from HOST FILE... writes files. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const generic = ["cursor", "antigravity", "opencode", "pi", "dsh"];
const hosts = ["claude-code", "codex", ...generic];
const external = hosts.filter((host) => host !== "pi"); // Pi embeds its tools.
const lib = "hooks/scripts/lib";
const local = new Set(["hook-io.js", "transcript.js", "native-memory.js", "history-ids.js", "zod-schema.js"]);
const common = [
  "activity.js", "agent-memory.js", "agent-query.js", "anchors.js", "command-input.js",
  "commands.js", "compaction.js", "config.js", "profile-store.cjs", "consolidate.js", "credentials.js", "connection.js", "connection-policy.js", "service.js", "profiles.js", "profile-choice.js", "constants.js",
  "engine-status.js", "everos.js", "join-review.js", "join-switch.js", "switch-prompt.js", "connection-summary.js", "workspace.js", "project-init.js", "connectors.js", "join.js", "pairing.js", "notice.js", "progress.js", "project-tools.js", "query.js",
  "history-owner.js", "private-input.js", "recall.js", "render.js", "search.js", "session.js", "state-data.js", "state.js", "sync-history.js",
  "tokens.js", "web-login.js",
];
const extras = [
  "generic-capture.js", "generic-transcript.js", "generic-turn.js", "native-tools.js", "tool-guard-core.js",
];
const nativeTools = ["opencode", "pi", "dsh"];
const nativeSkills = [...nativeTools, "hermes"];
const mcpTools = hosts.filter((host) => !nativeTools.includes(host));
const groups = new Map([
  ...common.map((name) => [name, [hosts]]),
  ...extras.map((name) => [name, [generic]]),
  ["skills/everos-manage/SKILL.md", [nativeSkills, mcpTools]],
  ["skills/handoff/SKILL.md", [nativeSkills, mcpTools]],
  ["skills/project-memory/SKILL.md", [nativeSkills, mcpTools]],
  ["join.html", [[...hosts, "hermes"]]],
  ["mcp.js", [external]],
  ["hooks/node.sh", [external]],
]);

function forHost(name, text, host) {
  if (name !== "constants.js") return text;
  const prefix = host === "codex" ? "$everos:" : host === "pi" ? "/everos " : (host === "dsh" || host === "antigravity") ? "/everos-" : "/everos:";
  return text
    .replace(/^export const AGENT_NAME = .*$/m, () => `export const AGENT_NAME = "${host}";`)
    .replace(/^export const COMMAND_PREFIX = .*$/m, () => `export const COMMAND_PREFIX = "${prefix}";`);
}

function compareFile(name, peers, source, problems, writes) {
  const relative = common.includes(name) || extras.includes(name) ? path.join(lib, name) : name;
  const versions = new Map();
  for (const host of peers) {
    const file = path.join(root, host, relative);
    if (!fs.existsSync(file)) {
      if (!fs.existsSync(path.dirname(file))) throw new Error(`Missing directory for ${file}`);
      if (!source || host === source) problems.push(`Missing: ${host}/${relative}`);
      continue;
    }
    if (!fs.lstatSync(file).isFile()) throw new Error(`Expected a regular file: ${file}`);
    const text = fs.readFileSync(file, "utf8");
    if (text !== forHost(name, text, host)) {
      problems.push(`Incorrect host settings: ${host}/${relative}`);
    }
    versions.set(host, text);
  }
  // Ignore host-specific constants when comparing the other copies. Never
  // choose a winner between diverging edits in two destination folders.
  const others = new Map();
  for (const [host, text] of versions) {
    if (host === source) continue;
    const key = forHost(name, text, "shared");
    if (!others.has(key)) others.set(key, []);
    others.get(key).push(host);
  }
  if (others.size > 1) {
    const variants = [...others.values()].map((hosts) => hosts.join(", "));
    problems.push(`Different copies of ${relative}: ${variants.join(" vs ")}`);
  } else if (source && versions.has(source)) {
    for (const host of peers) {
      const text = forHost(name, versions.get(source), host);
      if (versions.get(host) !== text) writes.push([path.join(root, host, relative), text]);
    }
  }
}

// These hosts assemble their runtimes at install time. Exercise the actual
// installers in throwaway profiles, never write generated copies into Git.
async function checkDesktop(host, problems) {
  const { configure } = await import(`../${host}/install.mjs`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-parity-"));
  try {
    const workbuddy = host === "workbuddy";
    const report = configure("install", workbuddy ? path.join(root, host) : root, dir);
    const connector = workbuddy ? path.join(dir, "mcp.json") : report.connector;
    const runtime = path.dirname(JSON.parse(fs.readFileSync(connector)).mcpServers.everos.args[0]);
    function compare(from, to = from, source = "claude-code") {
      const file = path.join(runtime, to);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
          !fs.readFileSync(file).equals(fs.readFileSync(path.join(root, source, from)))) {
        problems.push(`Different installed copy: ${host}/${to}`);
      }
    }
    for (const name of common) {
      compare(lib + "/" + name, lib + "/" + (name === "constants.js" ? "base-" : "") + name);
    }
    for (const file of ["mcp.js", "join.html", "hooks/scripts/capture.js", "hooks/scripts/flush.js",
      "hooks/scripts/session-start.js", "hooks/scripts/tool-guard.js"]) compare(file);
    if (workbuddy) {
      compare(lib + "/hook-io.js", lib + "/base-hook-io.js");
      for (const name of ["generic-turn.js", "generic-transcript.js"]) compare(lib + "/" + name, lib + "/" + name, "cursor");
    } else {
      compare(lib + "/transcript.js", lib + "/base-transcript.js");
      compare(lib + "/tool-events.js", lib + "/tool-events.js", "workbuddy");
      compare(lib + "/generic-turn.js", lib + "/generic-turn.js", "cursor");
      compare(lib + "/hook-io.js");
    }
    const worker = "skills/import-history/scripts/history.mjs";
    if (!fs.readFileSync(path.join(dir, worker)).equals(fs.readFileSync(path.join(root, "claude-code", worker)))) {
      problems.push(`Different installed copy: ${host}/${worker}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main(args) {
  const check = !args.length || (args.length === 1 && args[0] === "--check");
  if (!check && (args[0] !== "--from" || args.length < 3 || !hosts.includes(args[1]))) {
    throw new Error("Usage: sync-shared.mjs [--check | --from HOST FILE...]");
  }
  const source = check ? null : args[1];
  const writes = [];
  const problems = [];
  const names = check ? groups.keys() : new Set(args.slice(2));
  for (const name of names) {
    const sets = groups.get(name) ?? [];
    const targets = source ? sets.filter((peers) => peers.includes(source)) : sets;
    if (!targets.length) throw new Error(`Not shared by ${source}: ${name}`);
    for (const peers of targets) compareFile(name, peers, source, problems, writes);
  }
  if (check) {
    for (const host of ["workbuddy", "qwenwork"]) await checkDesktop(host, problems);
    for (const host of hosts) {
      for (const name of fs.readdirSync(path.join(root, host, lib))) {
        if (name.endsWith(".js") && !local.has(name) && !groups.get(name)?.some((peers) => peers.includes(host))) {
          problems.push(`Unclassified module: ${host}/${lib}/${name}`);
        }
      }
    }
  }
  if (problems.length) throw new Error(problems.join("\n"));
  for (const [file, text] of writes) {
    fs.writeFileSync(file, text, { mode: file.endsWith("node.sh") ? 0o755 : 0o644 });
  }
  console.log(check ? `Verified ${hosts.length} standalone plugins and 2 assembled desktop plugins.` : `Updated ${writes.length} copies from ${source}.`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
