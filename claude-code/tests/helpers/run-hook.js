import store from "../../hooks/scripts/lib/profile-store.cjs";
import os from "node:os";
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Temp directories this helper made, removed when the process exits (a failing test included). */
const created = [];
process.on("exit", () => {
  for (const dir of created) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort at exit */ }
  }
});

export function tempDir(prefix = "everos2-plugin-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/**
 * A sandbox for one hook run: its own HOME, data dir, client.json and
 * plugin.json, so a test never reads the developer's real ~/.config/everos2/*
 * or inherits EVEROS_PLUGIN_* overrides from the shell.
 */
export function sandbox({ url, key, subject = "alice", client, plugin } = {}) {
  const home = tempDir();
  const clientConfig = path.join(home, "client.json");
  const pluginConfig = path.join(home, "plugin.json");
  const body = client === undefined ? { url, key, subject } : client;
  if (body !== null) fs.writeFileSync(clientConfig, JSON.stringify(body), { mode: 0o600 });
  // Connected fixtures represent a user who already accepted this identity.
  if (body?.key && body.url) {
    const data = store.load(clientConfig);
    store.approve(clientConfig, path.basename(root), store.fingerprint(data.default, data.profiles[data.default]));
  }
  if (plugin !== undefined && plugin !== null) {
    fs.writeFileSync(pluginConfig, typeof plugin === "string" ? plugin : JSON.stringify(plugin), { mode: 0o600 });
  }
  return {
    home,
    dataDir: path.join(home, "data"),
    pluginConfig,
    env: {
      HOME: home,
      CLAUDE_PLUGIN_DATA: path.join(home, "data"),
      EVEROS_AUTH__CLIENT_CONFIG: clientConfig,
      EVEROS_PLUGIN_CONFIG: pluginConfig,
    },
  };
}

/** Spawn a script exactly as the host would: JSON on stdin, JSON on stdout. */
export function runHookScript(relativeScriptPath, stdinObject, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, relativeScriptPath)], {
      // Only what the test hands over: no EVEROS_* from the developer's shell.
      env: { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const killer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("hook did not exit within 20s")); }, 20000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(killer);
      let json = null;
      if (stdout.trim()) { try { json = JSON.parse(stdout); } catch { /* leave null; a test will assert on it */ } }
      resolve({ code, stdout, stderr, json });
    });
    child.stdin.end(typeof stdinObject === "string" ? stdinObject : JSON.stringify(stdinObject));
  });
}
