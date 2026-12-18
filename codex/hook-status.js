// Read only. The MCP client and the Codex app server are separate processes.
// Neither a successful sign-in nor old trust hashes prove a hook can run.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import readline from "node:readline";

const unknown = "not_verified";

export function codexSurface(client, origin) {
  const hints = new Set();
  for (const raw of [client?.name, client?.title, origin]) {
    if (typeof raw !== "string") continue;
    const value = raw.trim().toLowerCase().replace(/[-_ ]+/g, " ");
    if (value === "codex desktop" || value === "codexdesktop") hints.add("desktop");
    if (value === "codex cli" || value === "codexcli") hints.add("cli");
  }
  return hints.size === 1 ? [...hints][0] : "unknown";
}

function eventNames() {
  const manifest = JSON.parse(fs.readFileSync(new URL("./hooks/hooks.json", import.meta.url), "utf8"));
  return Object.entries(manifest.hooks).flatMap(([event, groups]) =>
    groups.flatMap(group => group.hooks.map(() => event.toLowerCase()))).sort();
}

export function classifyHooks(entry, features = {}) {
  if (features?.hooks === false || (features?.hooks == null && features?.codex_hooks === false)) return "disabled";
  if (!Array.isArray(entry?.hooks) || !Array.isArray(entry.errors) || entry.errors.length) return unknown;
  const own = entry.hooks.filter(h => h?.pluginId === "everos@everos2");
  if (!own.length) return unknown;
  if (own.some(h => h.trustStatus === "untrusted" || h.trustStatus === "modified")) return "untrusted";
  if (own.some(h => h.enabled === false)) return "disabled";
  if (own.some(h => h.enabled !== true || !["trusted", "managed"].includes(h.trustStatus) ||
      typeof h.eventName !== "string")) return unknown;
  const actual = own.map(h => h.eventName.toLowerCase()).sort();
  const expected = eventNames();
  return actual.length === expected.length && expected.every((event, i) => event === actual[i])
    ? "trusted" : unknown;
}

// Only run on a status check or completed join, never on each hook or message.
// No credentials, prompts or invite parameters are passed to the subprocess.
export async function readHookStatus(cwd) {
  const home = os.homedir();
  const env = {};
  for (const name of ["PATH", "HOME", "USERPROFILE", "SystemRoot", "LOCALAPPDATA", "APPDATA", "TMPDIR",
    "TEMP", "TMP", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  try {
    return await new Promise(resolve => {
      const server = spawn("codex", ["--disable", "remote_plugin", "app-server"], {
        cwd: home, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
      });
      let done = false;
      const finish = status => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        server.stdin.end();
        // Close only this short-lived reader, never the parent Codex session.
        const stop = setTimeout(() => server.kill("SIGKILL"), 500);
        stop.unref();
        server.once("exit", () => clearTimeout(stop));
        resolve(status);
      };
      const fail = () => finish(unknown);
      const timer = setTimeout(fail, 3000);
      server.on("error", fail);
      server.on("exit", fail);
      server.stdin.on("error", fail);
      server.stdout.on("error", fail);
      const send = (method, params, id) =>
        server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      const dir = cwd || home;
      let initialized = false, features, entry;
      readline.createInterface({ input: server.stdout }).on("line", line => {
        if (done) return;
        try {
          const { id, result, error } = JSON.parse(line);
          if (id == null) return;
          if (error || !result) return fail();
          if (id === 1 && !initialized) {
            initialized = true;
            send("initialized", {});
            send("config/read", { cwd: dir, includeLayers: false }, 2);
            send("hooks/list", { cwds: [dir] }, 3);
          } else if (id === 2) {
            if (!result.config || typeof result.config !== "object" || Array.isArray(result.config)) return fail();
            features = result.config.features ?? {};
          } else if (id === 3 && result.data?.length === 1) {
            entry = result.data[0];
          } else return fail();
          if (entry && features) finish(classifyHooks(entry, features));
        } catch { fail(); }
      });
      send("initialize", { clientInfo: { name: "everos-hook-status", version: "1" }, capabilities: {} }, 1);
    });
  } catch { return unknown; }
}

export function hookGuidance(status, surface, zh) {
  if (status === "trusted") return "";
  const desktop = zh ? "桌面端请打开「设置 → 钩子 → EverOS 2.0 Memory」" :
    "On desktop, open Settings → Hooks → EverOS 2.0 Memory";
  const cli = zh ? "命令行版请在 Codex 中输入 /hooks，选择 EverOS" :
    "In the CLI, enter /hooks and select EverOS";
  const where = surface === "desktop" ? desktop : surface === "cli" ? cli
    : [desktop, cli].join(zh ? "。" : ". ");
  if (status === "disabled") return zh
    ? "Codex 已禁用全部或部分 EverOS 钩子。" + where + "。请检查启用状态。"
    : "Some or all EverOS hooks are disabled. " + where + ". Check which hooks are enabled.";
  if (status === "untrusted") return zh
    ? "EverOS 有待审核的钩子。" + where + "。如需自动记忆，请本人审核并信任后，在项目目录里新开对话。"
    : "EverOS hooks need review. " + where + ". For automatic memory, review and trust them yourself, then start a new conversation in the project folder.";
  return zh ? "暂时无法确认自动记忆是否就绪。" + where + "。请查看钩子状态。"
    : "Automatic memory could not be verified. " + where + ". Check the hook status.";
}
