// WorkBuddy Desktop (macOS) reads MCP servers and command hooks from two
// different user files. Keep unrelated servers, matchers and hooks intact.
import fs from "node:fs";
import { withDesktopSkills } from "../scripts/desktop-skills.mjs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const events = {
  SessionStart: "session-start.js",
  UserPromptSubmit: "recall.js",
  PreToolUse: "tool-guard.js",
  Stop: "capture.js",
  SessionEnd: "flush.js",
  PreCompact: "flush.js",
};
const marker = " # everos-workbuddy-hook";
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

function read(file) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Refusing to replace a symlinked WorkBuddy configuration file.");
  }
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}

function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

// Build from the same canonical files in a checkout and in an engine bundle.
// Publish a complete revision before changing either desktop configuration file.
function runtimeFiles(source) {
  const canonical = path.resolve(source, "../claude-code");
  const scripts = "hooks/scripts";
  const lib = scripts + "/lib";
  const files = new Map();
  function add(rel, from) { files.set(rel, fs.readFileSync(from, "utf8")); }
  add("mcp.js", path.join(canonical, "mcp.js"));
  add("join.html", path.join(canonical, "join.html"));
  for (const name of new Set(Object.values(events))) {
    const rel = scripts + "/" + name;
    add(rel, path.join(name === "recall.js" ? source : canonical, rel));
  }
  for (const name of fs.readdirSync(path.join(canonical, lib)).sort()) {
    if (!/\.c?js$/.test(name)) continue;
    const rel = lib + "/" + name;
    add(rel, path.join(name === "transcript.js" ? source : canonical, rel));
  }
  const shared = lib + "/shared.js";
  const imports = fs.readFileSync(path.join(source, shared), "utf8");
  files.set(shared, imports.replaceAll("../../../../cursor/hooks/scripts/lib/", "./")
    .replaceAll("../../../../claude-code/hooks/scripts/lib/", "./"));
  add(lib + "/tool-events.js", path.join(source, lib, "tool-events.js"));
  const io = lib + "/hook-io.js";
  files.set(lib + "/base-hook-io.js", files.get(io));
  add(io, path.join(source, io));
  const constants = lib + "/constants.js";
  files.set(lib + "/base-constants.js", files.get(constants));
  files.set(constants, 'export * from "./base-constants.js";\nexport const AGENT_NAME = "workbuddy";\nexport const COMMAND_PREFIX = "everos ";\n');
  for (const name of ["generic-turn.js", "generic-transcript.js"]) {
    add(lib + "/" + name, path.resolve(source, "../cursor", lib, name));
  }
  add("package.json", path.join(source, "package.json"));
  return files;
}

function prepareRuntime(parent, files, root) {
  if (fs.existsSync(root)) {
    for (const [rel, data] of files) {
      const file = path.join(root, rel);
      if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== data) {
        throw new Error("Incomplete WorkBuddy runtime. Uninstall and reinstall the adapter.");
      }
    }
    return;
  }
  fs.mkdirSync(parent, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(parent, ".stage-"));
  try {
    for (const [rel, data] of files) {
      const dest = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
    }
    try { fs.renameSync(tmp, root); }
    catch (error) { if (!["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export function configure(action, source, dir = process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), ".workbuddy-ai")) {
  const apply = () => withDesktopSkills(action, "workbuddy", path.dirname(path.resolve(source)), dir,
    () => configureDesktop(action, source, dir));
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

const legacyHosts = ["codex", "claude-code"];
const legacyScript = host => path.join(os.homedir(), ".config/everos2/plugins", host, "mcp.js");

// Migrate only the known direct Node launchers. Keep the user's executable,
// profile, permissions and other options in place. Remember just the old host
// so uninstall can reverse the path change without storing any credentials.
function bridgePlan(server, parent, root) {
  const args = [path.join(root, "mcp.js")];
  const managed = { EVEROS_WORKBUDDY_MANAGED: "1" };
  if (server === undefined) return { next: { type: "stdio", command: process.execPath, args, env: managed } };
  if (!server || (server.type !== undefined && server.type !== "stdio") ||
      typeof server.command !== "string" || path.basename(server.command) !== "node" ||
      !Array.isArray(server.args) || server.args.length !== 1 || typeof server.args[0] !== "string" ||
      (server.env !== undefined && (!server.env || typeof server.env !== "object" || Array.isArray(server.env)))) {
    return null;
  }
  const [script] = server.args;
  const env = { ...server.env };
  const previous = env.EVEROS_WORKBUDDY_RESTORE;
  if (env.EVEROS_WORKBUDDY_MANAGED === "1") {
    const revision = path.basename(path.dirname(script));
    if (!/^[a-f0-9]{64}$/.test(revision) || script !== path.join(parent, revision, "mcp.js")) return null;
    const next = { ...server, args };
    if (previous === undefined) return { next: { ...next, command: process.execPath } };
    if (!legacyHosts.includes(previous)) return null;
    delete env.EVEROS_WORKBUDDY_MANAGED;
    delete env.EVEROS_WORKBUDDY_RESTORE;
    const restore = { ...server, args: [legacyScript(previous)], env };
    if (!Object.keys(env).length) delete restore.env;
    return { next, restore };
  }
  const host = legacyHosts.find(name => script === legacyScript(name));
  if (!host || previous !== undefined || env.EVEROS_WORKBUDDY_MANAGED !== undefined) return null;
  return {
    migratedFrom: host, restore: server,
    next: { ...server, args, env: { ...env, ...managed, EVEROS_WORKBUDDY_RESTORE: host } },
  };
}

function configureDesktop(action, source, dir) {
  const files = ["settings.json", "mcp.json"].map(name => path.join(dir, name));
  const original = files.map(read);
  for (const value of original) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid WorkBuddy configuration.");
  }
  const [settings, mcp] = structuredClone(original);
  const remove = action === "uninstall";
  const check = action === "check";
  const hooks = settings.hooks ?? {};
  const servers = mcp.mcpServers ?? {};
  if ([hooks, servers].some(v => typeof v !== "object" || Array.isArray(v))) throw new Error("Invalid WorkBuddy hooks or MCP configuration.");
  if (settings.disableAllHooks && !remove && !check) throw new Error("WorkBuddy command hooks are disabled in settings.");
  const parent = path.join(dir, "everos-managed-runtime");
  if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Refusing to manage a symlinked WorkBuddy runtime directory.");
  }
  const payload = remove ? new Map() : runtimeFiles(source);
  const hash = createHash("sha256");
  for (const [rel, data] of payload) hash.update(rel).update("\0").update(data).update("\0");
  const root = path.join(parent, hash.digest("hex"));
  const bridge = bridgePlan(servers.everos, parent, root);
  if (!bridge && !remove && !check) {
    throw new Error("Existing WorkBuddy MCP server 'everos' is unmanaged; rename it before installing.");
  }
  if (check && bridge?.migratedFrom) {
    return { ok: false, installed: false, enabled: false,
      error: "Legacy EverOS MCP bridge detected. Run node scripts/install.mjs update --hosts workbuddy from the plugins directory." };
  }
  let installed = Boolean(bridge) && isDeepStrictEqual(servers.everos, bridge.next);
  if (check) installed &&= [...payload].every(([rel, content]) => {
    const file = path.join(root, rel);
    return fs.existsSync(file) && fs.readFileSync(file, "utf8") === content;
  });
  if (!remove && !check) prepareRuntime(parent, payload, root);
  if (!check) {
    if (!remove) servers.everos = bridge.next;
    else if (bridge?.restore) servers.everos = bridge.restore;
    else if (bridge) delete servers.everos;
    if (Object.keys(servers).length || mcp.mcpServers) mcp.mcpServers = servers;
  }

  for (const [event, file] of Object.entries(events)) {
    const command = quote(process.execPath) + " " + quote(path.join(root, "hooks/scripts", file)) + marker;
    const group = { ...(event === "PreToolUse" ? { matcher: "mcp__everos__.*" } : {}), hooks: [{ type: "command", command, timeout: 30 }] };
    const groups = hooks[event] ?? [];
    installed &&= groups.some(g => isDeepStrictEqual(g, group));
    if (check) continue;
    const keep = groups.flatMap(g => {
      if (!Array.isArray(g.hooks)) return [g];
      const retained = g.hooks.filter(h => !h.command?.endsWith(marker));
      if (retained.length === g.hooks.length) return [g];
      return retained.length ? [{ ...g, hooks: retained }] : [];
    });
    if (!remove) keep.push(group);
    if (keep.length) hooks[event] = keep;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length || settings.hooks) settings.hooks = hooks;
  if (!check) {
    const updates = [settings, mcp];
    const written = [];
    try {
      for (let i = 0; i < files.length; i++) {
        if (isDeepStrictEqual(original[i], updates[i])) continue;
        const existed = fs.existsSync(files[i]);
        if (!isDeepStrictEqual(original[i], read(files[i]))) throw new Error("WorkBuddy settings changed during install; retry.");
        save(files[i], updates[i]);
        written.push([i, existed]);
      }
    } catch (error) {
      for (const [i, existed] of written.reverse()) {
        if (!isDeepStrictEqual(read(files[i]), updates[i])) continue;
        if (existed) save(files[i], original[i]);
        else fs.unlinkSync(files[i]);
      }
      throw error;
    }
    if (remove && fs.existsSync(parent)) {
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)) {
          fs.rmSync(path.join(parent, entry.name), { recursive: true });
        }
      }
    }
    installed = !remove;
  }
  const enabled = installed && !settings.disableAllHooks;
  return { ok: !check || enabled, installed, enabled,
    ...(!remove && bridge?.migratedFrom ? { migratedFrom: bridge.migratedFrom } : {}) };
}
