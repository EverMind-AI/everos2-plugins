import { parseSetupText } from "#everos/input-format";

// Only read locale hints on the host envelope, never user text or tool arguments.
export function hostLocale(...sources) {
  for (const s of sources) {
    const hint = s?.uiLanguage ?? s?.ui_language ?? s?.uiLocale ?? s?.ui_locale ?? s?.locale ?? s?._meta?.["openai/locale"];
    if (typeof hint === "string" && hint.trim()) return hint;
  }
}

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

export function unpackCommand(text) {
  return text.replace(SKILL_LINK, "$1");
}

/** Wrappers the host injects around or beside the user's own words. */
const NOISE_TAGS = [
  "system-reminder", "ide_selection", "command-name", "command-message",
  "command-args", "local-command-stdout", "local-command-caveat",
  "everos_memory", "attachment", "function_results", "tool_result",
  // The host wraps these in a user entry that carries promptSource, so they
  // look exactly like something the user typed.
  "task-notification", "ide_opened_file",
  // AMUX appends where its terminals run to the end of the prompt, for the agent;
  // over a thousand characters, it would fill the query and be clipped mid-block.
  "amux_terminal_context", "amux_output_style",
  // Codex may append this to a command's user message in its rollout.
  "environment_context",
];
const PAIRED_NOISE = new RegExp(`<(${NOISE_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, "gi");
const STRAY_NOISE = new RegExp(`<\\/?(${NOISE_TAGS.join("|")})\\b[^>]*>`, "gi");

/** Only the host's wrappers. Capture reuses this; it must not touch the user's
 *  own code fences, which the query path folds away but memory keeps. */
export function stripHostWrappers(s) {
  return String(s ?? "").replace(PAIRED_NOISE, "").replace(STRAY_NOISE, "");
}

// Unwrap only an entire Claude Code paste with matching boundary IDs. Do
// not change how the host recognizes commands, quotes or tool results.
function invitationText(raw) {
  const paste = /^<pasted_content id="([a-z0-9_-]{1,96})">\r?\n([^<>]+?)\r?\n<\/pasted_content id="\1">$/gim;
  const text = literalInput(raw.replace(paste, "$2")).trim();
  if (!text || text.length > 16384) return "";
  return text;
}

function nonEmptyId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed !== "unknown" && trimmed !== "default" ? trimmed : null;
}

export function parentSessionIdOf(input) {
  if (!input || typeof input !== "object") return null;
  return (
    nonEmptyId(input.parent_session_id)
    ?? nonEmptyId(input.parentSessionId)
    ?? nonEmptyId(input.parent_conversation_id)
    ?? nonEmptyId(input.parentConversationId)
    ?? nonEmptyId(input.parent_thread_id)
    ?? nonEmptyId(input.parentThreadId)
  );
}

function hasNonEmptyValue(value) {
  return typeof value === "string" ? value.trim() !== "" : Boolean(value);
}

function isPrimaryInput(input) {
  if (!input || typeof input !== "object") return true;
  if (input.primary === false || input.is_subagent === true || input.isSubagent === true) return false;
  return !(
    hasNonEmptyValue(input.agent_id)
    || hasNonEmptyValue(input.subagent_id)
    || Boolean(parentSessionIdOf(input))
  );
}

export function promptSession(input) {
  const id = input.session_id;
  return typeof id === "string" && id.trim() && id !== "unknown" && id !== "default" &&
    isPrimaryInput(input) ? id : undefined;
}

// Preserve a single complete user input. Model tool arguments are not prompts.
export function setupEvent(input) {
  const raw = String(input.prompt ?? "").trim();
  const text = raw.length <= 32768 ? invitationText(raw) : "";
  const request = parseSetupText(text);
  return { raw, id: input.session_id, session: promptSession(input), cwd: input.cwd, request: text ? request : null };
}

// Keep the raw ID distinct from the fallback for privacy commands that
// require a genuine host session. Missing identifiers cannot grant access.
export function sessionEvent(input = {}) {
  return {
    locale: hostLocale(input),
    prompt: input.prompt ?? "", turn: input.prompt_id ?? input.turn_id ?? null,
    id: input.session_id, transcript: input.transcript_path, cwd: input.cwd,
    primary: isPrimaryInput(input),
    parentSessionId: parentSessionIdOf(input),
  };
}
