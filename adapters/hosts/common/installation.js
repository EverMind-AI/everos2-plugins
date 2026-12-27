import { spawn } from "node:child_process";
// Both paths are relative to the installed hooks/scripts/lib directory.
import { fileURLToPath } from "node:url";
import { readJsonObject } from "#everos/configuration";

export function pluginVersion(source = "disk") {
  if (source === "loaded") return loadedVersion;
  const { version } = readJsonObject(new URL("../../../package.json", import.meta.url));
  return typeof version === "string" && version.length <= 64 &&
    /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) ? version : undefined;
}

// The build embeds this value in the module. A changed package.json is
// evidence about disk only, including when files are replaced piecemeal.
export const loadedVersion = /* embedded release */ pluginVersion();
export const historySkill = () => fileURLToPath(new URL("../../../skills/import-history/SKILL.md", import.meta.url));

// Bind to the history worker shipped inside this installation. No secrets,
// transcript text or paths are passed as process arguments.
export function startPersonal(binding,env) {
  if (!binding?.origin || !binding.host || !binding.fingerprint) return null;
  return new Promise(resolve => {
    const script = fileURLToPath(new URL("../../../skills/import-history/scripts/history.mjs",import.meta.url));
    const child = spawn(process.execPath,[script,"--first-personal"],{
      stdio:["ignore","ignore","ignore","ipc"],detached:true,env,windowsHide:true,
    });
    const timer = setTimeout(() => finish(), 7000);
    function finish(value) {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      resolve(value ?? {source_status:"unavailable"});
    }
    child.once("error",()=>finish());
    child.once("exit",()=>finish());
    child.once("message",finish);
    child.send(binding,error=>{ if (error) finish(); });
  });
}
