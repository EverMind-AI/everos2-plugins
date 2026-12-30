// Both paths are relative to the installed hooks/scripts/lib directory.
import { fileURLToPath } from "node:url";
import { readJsonObject } from "./config.js";

export function pluginVersion(source = "disk") {
  if (source === "loaded") return loadedVersion;
  const { version } = readJsonObject(new URL("../../../package.json", import.meta.url));
  return typeof version === "string" && version.length <= 64 &&
    /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) ? version : undefined;
}

// The build embeds this value in the module. A changed package.json is
// evidence about disk only, including when files are replaced piecemeal.
export const loadedVersion = "2.0.0-dev.21";
export const historySkill = () => fileURLToPath(new URL("../../../skills/import-history/SKILL.md", import.meta.url));
