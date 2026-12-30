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
