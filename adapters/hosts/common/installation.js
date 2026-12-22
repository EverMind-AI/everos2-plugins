// Both paths are relative to the installed hooks/scripts/lib directory.
import { fileURLToPath } from "node:url";
import { readJsonObject } from "#everos/configuration";

export const pluginVersion = () => readJsonObject(new URL("../../../package.json", import.meta.url)).version;
export const historySkill = () => fileURLToPath(new URL("../../../skills/import-history/SKILL.md", import.meta.url));
