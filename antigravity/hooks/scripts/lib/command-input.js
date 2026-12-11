/** Shared by command dispatch and transcript filtering in both hosts. */
import { stripHostWrappers } from "./query.js";

const COMMAND = /^(?:[/$]everos:(off|on|personal|status)(?:\s[\s\S]*)?|\/?everos\s+(off|on|personal|status))$/i;

export function parseCommand(prompt) {
  const text = stripHostWrappers(String(prompt ?? "")).trim();
  const sync = /^(?:[/$]everos:sync|\/?everos\s+sync)(?:\s+([\s\S]*))?$/i.exec(text);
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
