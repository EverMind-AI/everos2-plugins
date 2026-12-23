// QwenWork AI Desktop command hooks on macOS. Keep the installed runtime
// self-contained, including when the source is a temporary engine download.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { withDesktopSkills } from "../desktop/skills.mjs";
import { events, runtimeFiles, runtimeMatches } from "../desktop/runtime.mjs";

const marker = " # everos-qwenwork";
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function assemble(source, stage, root) {
  for (const [relative, data] of runtimeFiles(source)) {
    const file = path.join(stage, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  // QwenWork owns connector registration. Let its UI or built-in connector
  // import this file without embedding a profile, engine address or credential.
  const server = { command: process.execPath, args: [path.join(root, "mcp.js")] };
  fs.writeFileSync(path.join(stage, "mcp.json"), JSON.stringify({ mcpServers: { everos: server } }, null, 2));
  fs.writeFileSync(path.join(stage, ".managed"), "everos-qwenwork\n");
}

function registration(root, event, script) {
  const command = quote(process.execPath) + " " + quote(path.join(root, "hooks/scripts", script)) + marker;
  const matcher = event === "PreToolUse" ? { matcher: "^(?:mcp__everos__.*|qw-builtin_qwenwork_mcp_tool_call)$" } : {};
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

export function configure(action, source, dir = path.join(os.homedir(), ".qwenworkcn")) {
  // Older installers pass the parent directory of the plugin.
  const plugins = fs.existsSync(path.join(source, "qwenwork", "install.mjs")) ? path.join(source, "qwenwork") : source;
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
    const ready = installed && fs.existsSync(connector) && runtimeMatches(root, runtimeFiles(plugins)) &&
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
