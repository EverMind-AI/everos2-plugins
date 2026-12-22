// QwenWork AI Desktop command hooks on macOS. Keep the installed runtime
// self-contained, including when the source is a temporary engine download.
import fs from "node:fs";
import { withDesktopSkills } from "../scripts/desktop-skills.mjs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const events = {
  SessionStart: "session-start.js",
  UserPromptSubmit: "recall.js",
  PreToolUse: "tool-guard.js",
  Stop: "capture.js",
  SessionEnd: "flush.js",
  PreCompact: "flush.js",
};
const marker = " # everos-qwenwork";
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function assemble(plugins, stage, root) {
  const canonical = path.join(plugins, "claude-code");
  const scripts = path.join(stage, "hooks/scripts");
  const lib = path.join(scripts, "lib");
  fs.mkdirSync(lib, { recursive: true });
  const copy = (from, to) => fs.copyFileSync(path.join(plugins, "qwenwork", from), to);
  for (const name of ["mcp.js", "join.html", "package.json"]) {
    fs.copyFileSync(path.join(canonical, name), path.join(stage, name));
  }
  for (const name of new Set(Object.values(events))) {
    const target = path.join(scripts, name);
    if (name === "recall.js") copy("recall.mjs", target);
    else fs.copyFileSync(path.join(canonical, "hooks/scripts", name), target);
  }
  const shared = path.join(canonical, "hooks/scripts/lib");
  for (const file of fs.readdirSync(shared)) {
    if (!/\.(c?js|mjs)$/.test(file)) continue;
    const dest = ["constants.js", "transcript.js"].includes(file) ? "base-" + file : file;
    fs.copyFileSync(path.join(shared, file), path.join(lib, dest));
  }
  copy("transcript.mjs", path.join(lib, "transcript.js"));
  const flash = fs.readFileSync(path.join(plugins, "qwenwork/flash.mjs"), "utf8");
  fs.writeFileSync(path.join(lib, "flash.mjs"), flash
    .replaceAll("../claude-code/hooks/scripts/lib/", "./")
    .replaceAll("../workbuddy/hooks/scripts/lib/", "./"));
  for (const [host, file] of [["workbuddy", "tool-events.js"], ["cursor", "generic-turn.js"]]) {
    fs.copyFileSync(path.join(plugins, host, "hooks/scripts/lib", file), path.join(lib, file));
  }
  fs.writeFileSync(path.join(lib, "shared.js"), [
    'export { hasMemoryCleanupCall, includesCredential, isSetupMessage } from "./credentials.js";',
    'export { TOOL_RESULT_MAX_CHARS } from "./constants.js";',
    'export { extractText, truncateMiddle } from "./generic-turn.js";',
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(lib, "constants.js"),
    'export * from "./base-constants.js";\nexport const AGENT_NAME = "qwenwork";\nexport const COMMAND_PREFIX = "everos ";\n');
  // QwenWork owns connector registration. Let its UI or built-in connector
  // import this file without embedding a profile, engine address or credential.
  const server = { command: process.execPath, args: [path.join(root, "mcp.js")] };
  fs.writeFileSync(path.join(stage, "mcp.json"), JSON.stringify({ mcpServers: { everos: server } }, null, 2));
  fs.writeFileSync(path.join(stage, ".managed"), "everos-qwenwork\n");
}

function registration(root, event, script) {
  const command = quote(process.execPath) + " " + quote(path.join(root, "hooks/scripts", script)) + marker;
  const matcher = event === "PreToolUse" ? { matcher: "^mcp__everos__.*" } : {};
  return { ...matcher, hooks: [{ type: "command", command, timeout: 30 }] };
}

function updateHooks(settings, root, remove) {
  const hooks = settings.hooks ?? {};
  for (const [event, script] of Object.entries(events)) {
    const keep = (hooks[event] ?? []).flatMap(group => {
      if (!Array.isArray(group.hooks)) return [group];
      const others = group.hooks.filter(h => !h.command?.endsWith(marker));
      if (others.length === group.hooks.length) return [group];
      return others.length ? [{ ...group, hooks: others }] : [];
    });
    if (!remove) keep.push(registration(root, event, script));
    if (keep.length) hooks[event] = keep;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length) settings.hooks = hooks;
  else delete settings.hooks;
}

export function configure(action, plugins, dir = path.join(os.homedir(), ".qwenworkcn")) {
  const apply = () => withDesktopSkills(action, "qwenwork", plugins, dir,
    () => configureDesktop(action, plugins, dir));
  if (action === "check") return apply();
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, ".everos-install.lock");
  fs.mkdirSync(lock);
  try {
    return apply();
  } finally {
    fs.rmdirSync(lock);
  }
}

function configureDesktop(action, plugins, dir) {
  const root = path.join(dir, "everos-runtime");
  const file = path.join(dir, "settings.json");
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Refusing to replace a symlinked QwenWork settings file.");
  }
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  const settings = JSON.parse(existing ?? "{}");
  if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
      (settings.hooks != null && (typeof settings.hooks !== "object" || Array.isArray(settings.hooks)))) {
    throw new Error("Expected a JSON settings object with optional hooks.");
  }
  const disabled = settings.disableAllHooks === true || settings.hooksConfig?.enabled === false ||
    settings.hooksConfig?.headlessFastMode === true;
  const installed = fs.existsSync(root);
  if (installed && (fs.lstatSync(root).isSymbolicLink() ||
      fs.readFileSync(path.join(root, ".managed"), "utf8") !== "everos-qwenwork\n")) {
    throw new Error("Unmanaged QwenWork runtime directory.");
  }
  const connector = path.join(root, "mcp.json");
  if (action === "check") {
    const ready = installed && fs.existsSync(connector) && fs.existsSync(path.join(root, "mcp.js")) &&
      ["flash.mjs", "shared.js", "tool-events.js", "generic-turn.js", "base-transcript.js", "transcript.js"].every(
        name => fs.existsSync(path.join(root, "hooks/scripts/lib", name))) &&
      Object.entries(events).every(([event, script]) =>
        fs.existsSync(path.join(root, "hooks/scripts", script)) &&
        settings.hooks?.[event]?.some(g => isDeepStrictEqual(g, registration(root, event, script))));
    return { installed: ready, enabled: ready && !disabled, ok: ready && !disabled, connector };
  }
  const remove = action === "uninstall";
  if (remove && !installed && !existing) return { installed: false, enabled: false, ok: true };
  if (!remove && disabled) throw new Error("QwenWork command hooks are disabled in settings.");
  updateHooks(settings, root, remove);
  const stage = fs.mkdtempSync(path.join(dir, ".everos-stage-"));
  const previous = path.join(dir, ".everos-previous-" + randomUUID());
  const tmp = stage + ".json";
  let swapped = false;
  try {
    if (!remove) assemble(plugins, stage, root);
    const changed = !isDeepStrictEqual(settings, JSON.parse(existing ?? "{}"));
    if (changed) fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    if ((fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null) !== existing) {
      throw new Error("QwenWork settings changed during install. Retry.");
    }
    if (installed) fs.renameSync(root, previous);
    if (!remove) {
      fs.renameSync(stage, root);
      swapped = true;
    }
    if (changed) fs.renameSync(tmp, file);
  } catch (error) {
    if (swapped) fs.renameSync(root, stage);
    if (fs.existsSync(previous)) fs.renameSync(previous, root);
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }
  fs.rmSync(previous, { recursive: true, force: true });
  return { installed: !remove, enabled: !remove, ok: true, ...(remove ? {} : { connector }) };
}
