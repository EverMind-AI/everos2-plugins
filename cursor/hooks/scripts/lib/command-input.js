/** Shared by command dispatch and transcript filtering in all JavaScript hosts. */
import { AGENT_NAME } from "./constants.js";

const SESSION_CONTROLS = AGENT_NAME === "codex" || AGENT_NAME === "claude-code";
// Desktop setup prompts are private even on hosts without natural-language pause/resume.
const FILTER_SETUP = SESSION_CONTROLS || AGENT_NAME === "workbuddy" || AGENT_NAME === "qwenwork";

// Changing a privacy preference requires a whole, literal user request. Neither
// extracted snippets, quoted examples nor an agent-supplied session id qualify.
function recordingCommand(raw) {
  if (!SESSION_CONTROLS || raw.length > 160 || /[\r\n]/.test(raw)) return null;
  const text = raw.replace(/[.!\u3002\uff01]+$/, "").trim().toLowerCase();
  const command = /^(?:[/$]everos:|\/?everos +)(pause|resume)$/.exec(text);
  if (command) return command[1];
  const en = /^(?:please +)?(pause|stop|disable|don't|do not|resume|restart|enable) +(?:everos +)?(?:recording|record|saving|save|memory)(?: +(?:for +)?this +(chat|conversation|session))?$/.exec(text);
  if (en) return /^(resume|restart|enable)$/.test(en[1]) ? "resume" : "pause";
  const zh = text.replace(/ +/g, "").replace(/^(?:\u8bf7)?(?:\u5e2e\u6211)?/, "");
  const direct = /^(?:everos)?(?:(?:\u8fd9\u6b21|\u672c\u6b21|\u672c|\u5f53\u524d|\u8fd9\u4e2a|\u8fd9\u6bb5)(?:\u7684)?(?:\u4f1a\u8bdd|\u5bf9\u8bdd|\u804a\u5929)?)?(\u4e0d\u8981|\u522b|\u4e0d|\u6682\u505c|\u505c\u6b62|\u5173\u95ed|\u5173\u6389|\u6062\u590d|\u7ee7\u7eed|\u91cd\u65b0\u5f00\u542f)(?:(?:\u8fd9\u6b21|\u672c\u6b21|\u672c|\u5f53\u524d|\u8fd9\u4e2a|\u8fd9\u6bb5)(?:\u4f1a\u8bdd|\u5bf9\u8bdd|\u804a\u5929)?\u7684?)?(?:everos)?(?:\u81ea\u52a8)?(?:\u8bb0\u5f55|\u4fdd\u5b58\u8bb0\u5fc6|\u8bb0\u5fc6|\u4e0a\u4f20)(?:(?:\u8fd9\u6b21|\u672c\u6b21|\u672c|\u5f53\u524d|\u8fd9\u4e2a|\u8fd9\u6bb5)(?:\u4f1a\u8bdd|\u5bf9\u8bdd|\u804a\u5929))?$/.exec(zh);
  if (direct) return /^(\u6062\u590d|\u7ee7\u7eed|\u91cd\u65b0\u5f00\u542f)$/.test(direct[1]) ? "resume" : "pause";
  return null;
}

// Setup without a code still belongs in the host, never in automatic memory.
export function setupRequest(prompt) {
  return FILTER_SETUP && typeof prompt === "string" && (
    /\b(?:install|connect|join|set up|configure|sign in to)\b.{0,64}\beveros\b/i.test(prompt)
    || /(?:\u5b89\u88c5|\u63a5\u5165|\u8fde\u63a5|\u8fde\u4e0a|\u52a0\u5165|\u914d\u7f6e|\u767b\u5f55).{0,30}everos|everos.{0,30}(?:\u5b89\u88c5|\u63a5\u5165|\u8fde\u63a5|\u9080\u8bf7|\u767b\u5f55)/i.test(prompt)
  );
}

export function requestedRead(prompt) {
  const text = literalInput(prompt);
  if (!text || /[\r\n]/.test(text)) return false;
  return /^(?:\u8bf7)?(?:\u5e2e\u6211|\u7ed9\u6211|\u5e2e\u5fd9)?(?:\u7528\s*everos\s*)?(?:\u67e5|\u641c\u7d22|\u641c\u4e00\u4e0b|\u770b\u770b|\u770b\u4e00\u4e0b|\u8bfb|\u68c0\u7d22|\u56de\u5fc6|\u627e\u4e00\u4e0b)/i.test(text)
    || /^(?:please +|(?:can|could|would) you +)?(?:search|read|look up|retrieve|check|find|show|recall)\b/i.test(text);
}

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
  const recording = recordingCommand(raw);
  if (recording) return { name: recording };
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
