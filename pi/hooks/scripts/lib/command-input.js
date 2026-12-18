/** Shared by command dispatch and transcript filtering in all JavaScript hosts. */
const COMMAND = /^(?:(?:[/$]everos:|\/everos-)(off|on|personal|status)(?:\s[\s\S]*)?|\/?everos\s+(off|on|personal|status))$/i;
// Codex Desktop / IDE serializes a picked $ skill chip as a Markdown link:
//   [$everos:off](/path/to/skills/off/SKILL.md)
//   [$everos:off?label=Everos%3A+Off&icon=...](/path/to/skills/off/SKILL.md)
// Unwrap only a leading $everos:<name> link so the regular patterns below
// validate the command name and any trailing arguments (e.g. sync <project>).
const SKILL_LINK = /^\[\s*(\$everos:[^\s?\]\r\n]+)(?:\?[^\]\r\n]*)?\]\((?:\\[^\r\n]|[^)\\\r\n])+\)(?=\s|$)/i;

// Only complete, peripheral IDE metadata can surround a literal instruction.
// General query cleanup also drops tool results and quoted data. It cannot
// be used to decide whether to approve a login or send an invitation.
const IDE_TAG = /<(\/?)(ide_opened_file|ide_selection|amux_terminal_context|environment_context)>/g;
export function literalInput(prompt) {
  const text = String(prompt ?? "").trim();
  if (!text.includes("<")) return text;
  let end = 0, literal = "", open = null;
  for (const match of text.matchAll(IDE_TAG)) {
    if (open) {
      if (!match[1] || match[2] !== open) return "";
      open = null;
      end = match.index + match[0].length;
      continue;
    }
    if (match[1]) return "";
    const before = text.slice(end, match.index).trim();
    if (before && literal) return "";
    literal ||= before;
    open = match[2];
  }
  const after = text.slice(end).trim();
  if (open || (literal && after)) return "";
  const value = literal || after;
  return /<\/?[a-z_][\w-]*(?:\s[^>]*)?>/i.test(value) ? "" : value;
}

export function parseCommand(prompt) {
  const raw = literalInput(prompt);
  const profile = /^(?:[/$]everos:|\/everos-|\/?everos +)profile(?: +([^\r\n]*))?$/i.exec(raw);
  if (profile) return { name: "profile", input: profile[1]?.trim() ?? "list" };
  const consent = /^(?:[/$]everos:|\/everos-|\/?everos +)confirm +([a-f0-9]{8})$/i.exec(raw);
  if (consent) return { name: "confirm", code: consent[1].toLowerCase() };
  if (/^(?:open everos(?: web)?|\u6253\u5f00\s*EverOS\s*\u7f51\u9875(?:\u7248)?)$/i.test(raw)) return { name: "web" };
  // Suppress legacy confirmations in transcripts without approving a login.
  if (/^(?:confirm everos sign-in|\u786e\u8ba4\u767b\u5f55\s*EverOS|everos +web) +[0-9]{6}$/i.test(raw)) {
    return { name: "web", error: "Use the sign-in command from your browser." };
  }
  const web = /^(?:[/$]everos:web|\/everos-web|\/everos +web)(?: +([^\r\n]+))?$/i.exec(raw.replace(SKILL_LINK, "$1"));
  if (web) {
    if (!web[1]) return { name: "web" };
    return /^[0-9]{6}$/.test(web[1]) ? { name: "web", code: web[1] } : { name: "web", error: "Use web with the six digits from your own browser." };
  }
  const text = raw.replace(SKILL_LINK, "$1");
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
