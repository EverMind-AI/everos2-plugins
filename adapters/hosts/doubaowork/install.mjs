// The GUI owns the connector and the personal ZIP. Only manage local files
// here. Never change the browser profile, server credentials or host approvals.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runtimeFiles } from "../desktop/runtime.mjs";

const host = "doubaowork";
const zipName = "everos-doubaowork.zip";
const marker = ".everos-managed";
const json = value => JSON.stringify(value, null, 2) + "\n";
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
function filesFor(source, root) {
  const files = runtimeFiles(source);
  const read = name => fs.readFileSync(path.join(source, name), "utf8");
  // Personal ZIPs installed before the registry migration load this path.
  files.set("hook.mjs", 'import "./hooks/scripts/hook.mjs";\n');
  files.set("probe.mjs", read("probe.mjs"));
  files.set("mcp.json", json({ mcpServers: { everos: {
    command: process.execPath, args: [path.join(root, "mcp.js")],
  } } }));
  files.set("plugin.json", json({
    name: "everos-doubaowork",
    description: "Save eligible prompts, final replies and filtered tool calls and results. Use the EverOS connector for explicit searches. The host does not support hook context injection.",
    extensions: { "com.doubao": { displayName: { en: "EverOS for Doubao Work" } } },
  }));
  const hooks = {};
  for (const name of ["UserPromptSubmit", "Stop"]) {
    hooks[name] = [{ hooks: [{ type: "command", command: 'node "$PLUGIN_ROOT/com.doubao/hooks/bridge.mjs" ' + name + " --capture-tools" }] }];
  }
  files.set("com.doubao/hooks/hooks.json", json({ hooks }));
  files.set("com.doubao/hooks/bridge.mjs", read("bridge.mjs"));
  for (const name of ["everos-manage", "project-memory", "handoff", "import-history"]) {
    const skill = "skills/" + name + "/SKILL.md";
    files.set(skill, read(skill));
  }
  return files;
}

function digest(files) {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) hash.update(name).update("\0").update(files.get(name)).update("\0");
  return hash.digest("hex");
}

function verify(root) {
  const files = new Map();
  const scan = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const key = prefix + entry.name;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(file, key + "/");
      else if (!entry.isFile()) throw new Error("Unexpected link or special file in " + root);
      else if (key !== marker) files.set(key, fs.readFileSync(file));
    }
  };
  if (stat(root)?.isDirectory()) scan(root, "");
  if (!files.has(zipName) || !stat(path.join(root, marker))?.isFile() ||
      fs.readFileSync(path.join(root, marker), "utf8") !== digest(files)) {
    throw new Error("Preserved unrecognized or edited Doubao Work runtime: " + root);
  }
  files.delete(zipName);
  files.delete("everos-doubaowork-events.zip");
  return digest(files);
}

function archiveFiles(dir, name, entries) {
  const options = { cwd: dir, stdio: "pipe", timeout: 30000 };
  if (fs.existsSync("/usr/bin/zip")) {
    execFileSync("/usr/bin/zip", ["-Xqr", name, ...entries], options);
  } else {
    execFileSync("python3", ["-I", "-m", "zipfile", "-c", name, ...entries], options);
  }
}

// Experimental events must never prevent installation of the main plugin.
function diagnosticZip(dir, script) {
  const stage = fs.mkdtempSync(path.join(dir, ".probe-"));
  const name = "everos-doubaowork-events.zip";
  try {
    const hooks = {};
    for (const event of ["UserPromptSubmit", "Stop", "PreToolUse", "PostToolUse"]) {
      hooks[event] = [{ hooks: [{ type: "command", command: 'node "$PLUGIN_ROOT/com.doubao/hooks/probe.mjs" ' + event }] }];
    }
    const sub = path.join(stage, "com.doubao/hooks");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, "hooks.json"), json({ hooks }));
    fs.writeFileSync(path.join(sub, "probe.mjs"), script);
    fs.writeFileSync(path.join(stage, "plugin.json"), json({
      name: "everos-doubaowork-events",
      description: "Temporary diagnostics. Records only event names and times on this device. Remove after testing.",
    }));
    archiveFiles(stage, name, ["plugin.json", "com.doubao"]);
    return fs.readFileSync(path.join(stage, name));
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

function prepare(dir, files) {
  for (const [name, value] of files) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, value, { mode: 0o600, flag: "wx" });
  }
  // Only the descriptor, the portable hook launcher and the four public
  // skills belong on the account. Keep local paths and settings out of it.
  archiveFiles(dir, zipName, ["plugin.json", "com.doubao", "skills"]);
  const probe = diagnosticZip(dir, files.get("probe.mjs"));
  fs.writeFileSync(path.join(dir, "everos-doubaowork-events.zip"), probe, { mode: 0o600 });
  files.set("everos-doubaowork-events.zip", probe);
  files.set(zipName, fs.readFileSync(path.join(dir, zipName)));
  fs.writeFileSync(path.join(dir, marker), digest(files), { mode: 0o600 });
}

export function configure(action, plugins, dir = path.join(os.homedir(), ".local/share/everos2/doubaowork-desktop")) {
  const installed = !!stat(dir);
  const current = installed ? verify(dir) : null;
  const connector = path.join(dir, "mcp.json");
  const archive = path.join(dir, zipName);
  if (action === "uninstall") {
    if (installed) fs.rmSync(dir, { recursive: true });
    return { ok: true, installed: false, enabled: false, state: "manual_removal",
      next: "Remove the EverOS personal plugin and its dedicated MCP connector in Doubao Work. Saved engine memories are unchanged." };
  }
  const files = filesFor(plugins, dir);
  const fresh = current === digest(files);
  if (action === "check" && !fresh) {
    return { ok: false, installed, enabled: false, state: installed ? "outdated" : "missing" };
  }
  if (!fresh) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const stage = fs.mkdtempSync(dir + ".stage-");
    const backup = stage + ".old";
    try {
      prepare(stage, files);
      if (installed) fs.renameSync(dir, backup);
      try { fs.renameSync(stage, dir); }
      catch (error) {
        if (installed) fs.renameSync(backup, dir);
        throw error;
      }
      if (installed) fs.rmSync(backup, { recursive: true });
    } finally {
      fs.rmSync(stage, { force: true, recursive: true });
    }
  }
  return { ok: true, installed: true, enabled: false, state: "manual_setup", archive, connector,
    diagnosticArchive: path.join(dir, "everos-doubaowork-events.zip"),
    next: "Local files ready. Configure the everos stdio connector from mcp.json and upload the ZIP as a personal plugin. The new ZIP enables filtered tool capture. The event probe is optional. Verify in a new chat. Desktop activation is not checked. Doubao Work does not support hook context injection. Ask Doubao to search EverOS explicitly." };
}
