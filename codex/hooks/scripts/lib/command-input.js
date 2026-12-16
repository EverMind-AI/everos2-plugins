/** Shared by command dispatch and transcript filtering in all JavaScript hosts. */
import { stripHostWrappers } from "./query.js";

const COMMAND = /^(?:(?:[/$]everos:|\/everos-)(off|on|personal|status)(?:\s[\s\S]*)?|\/?everos\s+(off|on|personal|status))$/i;
// Codex Desktop / IDE serializes a picked $ skill chip as a Markdown link:
//   [$everos:off](/path/to/skills/off/SKILL.md)
//   [$everos:off?label=Everos%3A+Off&icon=...](/path/to/skills/off/SKILL.md)
// Unwrap only a leading $everos:<name> link so the regular patterns below
// validate the command name and any trailing arguments (e.g. sync <project>).
const SKILL_LINK = /^\[\s*(\$everos:[^\s?\]\r\n]+)(?:\?[^\]\r\n]*)?\]\((?:\\[^\r\n]|[^)\\\r\n])+\)(?=\s|$)/i;

export function parseCommand(prompt) {
  const text = stripHostWrappers(String(prompt ?? "")).trim().replace(SKILL_LINK, "$1");
  const sync = /^(?:(?:[/$]everos:|\/everos-)sync|\/?everos\s+sync)(?:\s+([\s\S]*))?$/i.exec(text);
  if (sync) {
    let project = sync[1]?.trim();
    if (project && ((project.startsWith('"') && project.endsWith('"')) || (project.startsWith("'") && project.endsWith("'")))) {
      project = project.slice(1, -1).trim();
    }
    if (project === "--personal") return { name: "sync", personal: true };
    if (project?.startsWith("--")) return { name: "sync", error: "Use sync [project name or id] or sync --personal, without combining them." };
    return { name: "sync", ...(project !== undefined ? { project } : {}) };
  }
  const m = COMMAND.exec(text);
  return m ? { name: (m[1] ?? m[2]).toLowerCase() } : null;
}
