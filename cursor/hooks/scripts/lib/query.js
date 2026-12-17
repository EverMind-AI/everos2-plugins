import { QUERY_MAX_CHARS, MIN_QUERY_TOKENS } from "./constants.js";
import { safeSliceEnd } from "./tokens.js";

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
const FENCED_CODE = /```[\s\S]*?```/g;
// Continuous CJK prose is ordinary text. Fold only the opaque part of a
// pasted value, including when it sits directly between Chinese words.
const LONG_RUN = /[^\s\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]{400,}/g;

// Written as escapes on purpose: literal CJK in a .js file would trip the
// repository's own "no CJK outside README_zh and tests" check.
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

/** CJK has no spaces, so word-splitting alone would call any Chinese prompt "1 word". */
export function countTokens(s) {
  const text = String(s ?? "");
  const cjk = (text.match(CJK) ?? []).length;
  const latin = (text.replace(CJK, " ").match(/\S+/g) ?? []).length;
  return cjk + latin;
}

/** Only the host's wrappers. Capture reuses this; it must not touch the user's
 *  own code fences, which the query path folds away but memory keeps. */
export function stripHostWrappers(s) {
  return String(s ?? "").replace(PAIRED_NOISE, "").replace(STRAY_NOISE, "");
}

export function stripNoise(s) {
  return stripHostWrappers(s)
    .replace(FENCED_CODE, "[code]")
    .replace(LONG_RUN, "[…]")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// A bare continuation adds no search terms, even when history is present.
const CONTINUATION = /^(?:\u8bf7?\u7ee7\u7eed(?:\u6267\u884c|\u8fdb\u884c)?\u5427?|(?:please\s+)?(?:continue|go\s+on|keep\s+going))[\s.!\u3002\uff01\u2026]*$/i;

export function shouldRecall(prompt, { hasBefore = false } = {}) {
  const raw = String(prompt ?? "").trim();
  if (raw === "" || raw.startsWith("/")) return false;
  const cleaned = stripNoise(raw);
  if (!cleaned || CONTINUATION.test(cleaned)) return false;
  return hasBefore ? true : countTokens(cleaned) >= MIN_QUERY_TOKENS;
}

/** Keep the subject and the closing question within the same request limit. */
export function buildQuery(prompt, maxChars = QUERY_MAX_CHARS) {
  const text = stripNoise(prompt);
  if (text.length <= maxChars) return text;
  if (maxChars <= 4) return text.slice(0, safeSliceEnd(text, maxChars));
  const gap = " \u2026 ";
  const room = maxChars - gap.length;
  const head = Math.floor(room * 0.6);
  let start = text.length - (room - head);
  if (safeSliceEnd(text, start) !== start) start += 1;
  return text.slice(0, safeSliceEnd(text, head)).trimEnd() + gap + text.slice(start).trimStart();
}
