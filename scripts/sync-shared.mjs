#!/usr/bin/env node
/**
 * Sync canonical shared core files from `claude-code/` and `scripts/shared/`
 * into every standalone host adapter directory (`cursor`, `antigravity`,
 * `opencode`, `pi`, `dsh`) so each plugin directory works standalone when
 * installed from GitHub or copied by a host.
 *
 * Usage:
 *   node clients/plugins/scripts/sync-shared.mjs          # sync files
 *   node clients/plugins/scripts/sync-shared.mjs --check  # verify parity (exit 1 on drift)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const pluginsDir = path.resolve(scriptsDir, "..");
const canonical = path.join(pluginsDir, "claude-code");
const sharedExtrasDir = path.join(scriptsDir, "shared");
const checkOnly = process.argv.includes("--check");

const CORE_LIBS = [
  "activity.js",
  "anchors.js",
  "command-input.js",
  "commands.js",
  "config.js",
  "everos.js",
  "join.js",
  "notice.js",
  "query.js",
  "recall.js",
  "render.js",
  "session.js",
  "state.js",
];

const EXTRA_LIBS = ["generic-turn.js", "tool-guard-core.js", "native-tools.js"];

const TARGETS = [
  { dir: "cursor", agentName: "cursor", commandPrefix: "/everos:", includeMcp: true, includeNodeSh: true, includeSkill: true },
  { dir: "antigravity", agentName: "antigravity", commandPrefix: "/everos:", includeMcp: true, includeNodeSh: true, includeSkill: true },
  { dir: "opencode", agentName: "opencode", commandPrefix: "/everos:", includeMcp: true, includeNodeSh: true, includeSkill: true },
  { dir: "pi", agentName: "pi", commandPrefix: "/everos ", includeMcp: false, includeNodeSh: false, includeSkill: true },
  { dir: "dsh", agentName: "dsh", commandPrefix: "/everos:", includeMcp: true, includeNodeSh: true, includeSkill: true },
];

let drifted = [];

function syncFile(srcContent, destPath, mode = null) {
  const existing = fs.existsSync(destPath) ? fs.readFileSync(destPath, "utf8") : null;
  if (existing === srcContent) return;
  if (checkOnly) {
    drifted.push(path.relative(pluginsDir, destPath));
    return;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, srcContent, "utf8");
  if (mode !== null) fs.chmodSync(destPath, mode);
}

const baseConstants = fs.readFileSync(path.join(canonical, "hooks/scripts/lib/constants.js"), "utf8");

for (const t of TARGETS) {
  const root = path.join(pluginsDir, t.dir);
  const libDir = path.join(root, "hooks/scripts/lib");

  for (const name of CORE_LIBS) {
    const content = fs.readFileSync(path.join(canonical, "hooks/scripts/lib", name), "utf8");
    syncFile(content, path.join(libDir, name));
  }
  for (const name of EXTRA_LIBS) {
    const content = fs.readFileSync(path.join(sharedExtrasDir, name), "utf8");
    syncFile(content, path.join(libDir, name));
  }
  const constants = baseConstants
    .replace(/^export const AGENT_NAME = .*$/m, `export const AGENT_NAME = ${JSON.stringify(t.agentName)};`)
    .replace(/^export const COMMAND_PREFIX = .*$/m, `export const COMMAND_PREFIX = ${JSON.stringify(t.commandPrefix)};`);
  syncFile(constants, path.join(libDir, "constants.js"));

  if (t.includeMcp) {
    syncFile(fs.readFileSync(path.join(canonical, "mcp.js"), "utf8"), path.join(root, "mcp.js"), 0o755);
  }
  if (t.includeNodeSh) {
    syncFile(fs.readFileSync(path.join(canonical, "hooks/node.sh"), "utf8"), path.join(root, "hooks/node.sh"), 0o755);
  }
  if (t.includeSkill) {
    syncFile(
      fs.readFileSync(path.join(canonical, "skills/project-memory/SKILL.md"), "utf8"),
      path.join(root, "skills/project-memory/SKILL.md"),
    );
  }
}

if (checkOnly) {
  if (drifted.length) {
    console.error(`Shared plugin files out of sync:\n  ${drifted.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`OK: shared files in sync across ${TARGETS.length} adapters.`);
} else {
  console.log(`Synced shared core into ${TARGETS.map((t) => t.dir).join(", ")}.`);
}
