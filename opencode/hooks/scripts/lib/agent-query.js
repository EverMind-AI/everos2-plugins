import { includesCredential } from "./credentials.js";
import { AGENT_QUERY_MAX_CHARS } from "./constants.js";
import { stripHostWrappers } from "./query.js";
import { estimateHistoryTokens, safeSliceEnd } from "./tokens.js";

const HOST_MAP = {
  "claude-code": "claude_code",
  codex: "codex",
  cursor: "cursor",
  antigravity: "antigravity",
  opencode: "opencode",
  pi: "pi",
  dsh: "dsh",
  hermes: "hermes",
};

// Preserve redaction of truncated codes that are too short to recognise as a credential.
const INVITE_CODE_RE = /evr-inv-[a-z2-7]+/gi;
const HISTORY_MAX_TOKENS = 4096;
const HISTORY_MAX_CHARS = 3000; // Mirror BEFORE_CHARS in algo/agent/use.py.

/** Longest prefix of `text` whose JSON-encoded inner length <= `room`. */
function cutJsonHead(text, room) {
  if (room <= 0 || !text) return "";
  if (JSON.stringify(text).length - 2 <= room) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const end = safeSliceEnd(text, mid);
    if (JSON.stringify(text.slice(0, end)).length - 2 <= room) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, safeSliceEnd(text, low));
}

function cutJsonTail(text, room) {
  if (room <= 0 || !text) return "";
  if (JSON.stringify(text).length - 2 <= room) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    let start = text.length - mid;
    if (start > 0 && start < text.length) {
      const code = text.charCodeAt(start);
      if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    }
    if (JSON.stringify(text.slice(start)).length - 2 <= room) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let start = text.length - low;
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return text.slice(start);
}

/** Normalize plugin AGENT_NAME (`claude-code` / `codex`) to engine host identifier. */
export function engineHostName(agentName) {
  return HOST_MAP[agentName] ?? String(agentName ?? "");
}

// Fit whole exchanges before the engine clips history newest-first.
function packHistory(before, fitsEnvelope) {
  const turns = [];
  for (const entry of before ?? []) {
    if (!Array.isArray(entry) || typeof entry[1] !== "string") continue;
    const role = entry[0] === "assistant" ? "agent" : entry[0];
    if (role !== "user" && role !== "agent") continue;
    if (includesCredential(entry[1])) continue;
    const text = stripHostWrappers(entry[1]).replace(INVITE_CODE_RE, "[redacted-invite-code]").trim();
    if (!text) continue;
    if (role === "user" || !turns.length) turns.push([]);
    const turn = turns.at(-1);
    // Only the last assistant message is needed for a follow-up.
    if (turn.at(-1)?.[0] === "agent") turn.pop();
    turn.push([role, text]);
  }

  const fits = (pairs) => pairs.reduce((n, [, s]) => n + s.length, 0) <= HISTORY_MAX_CHARS
    && fitsEnvelope(pairs)
    && pairs.reduce((n, [, s]) => n + estimateHistoryTokens(s), 0) <= HISTORY_MAX_TOKENS;
  let history = [];
  for (const turn of turns.reverse()) {
    const candidate = [...turn, ...history];
    if (fits(candidate)) {
      history = candidate;
      continue;
    }
    if (history.length) break;

    // Only split an oversized newest exchange. Leave a short side intact
    // and keep both the opening and the closing options of the longer side.
    let low = 1;
    let high = Math.floor(HISTORY_MAX_CHARS / 2);
    while (low <= high) {
      const side = Math.floor((low + high) / 2);
      const clipped = turn.map(([role, s]) => {
        if (s.length <= side * 2 + 1) return [role, s];
        const head = s.slice(0, safeSliceEnd(s, side));
        const tail = s.slice(safeSliceEnd(s, s.length - side));
        return [role, head + "\u2026" + tail];
      });
      if (fits(clipped)) {
        history = clipped;
        low = side + 1;
      } else {
        high = side - 1;
      }
    }
    break;
  }
  return history;
}

/**
 * Build the structured `{"agent_memory":1,...}` query string within the engine's
 * 4,096-character `SearchIn.query` limit.
 *
 * Allocates up to 3/5 of available space to `message` (4:1 head/tail trim if
 * oversized) and fills remaining space newest-first from `before`.
 */
export function buildAgentQuery({
  message,
  session = "",
  host = "",
  cwd = "",
  before = [],
  compactions = 0,
  at = "",
  limit = AGENT_QUERY_MAX_CHARS,
}) {
  if (includesCredential(message)) return null;
  const cleanMsg = stripHostWrappers(message).replace(INVITE_CODE_RE, "[redacted-invite-code]").trim();
  if (!cleanMsg) return null;

  const normalizedCompactions = Number.isInteger(compactions) && compactions >= 0 ? compactions : 0;
  const normalizedAt = typeof at === "string" ? at.trim() : "";
  const make = (said, earlier) => JSON.stringify({
    agent_memory: 1,
    session: String(session ?? ""),
    host: String(host ?? ""),
    cwd: String(cwd ?? ""),
    compactions: normalizedCompactions,
    ...(normalizedAt ? { at: normalizedAt } : {}),
    message: said,
    before: earlier,
  });

  const shellLen = make("", []).length;
  const room = limit - shellLen;
  if (room <= 0) return null;

  let msg = cleanMsg;
  const maxMsg = Math.min(room, Math.max(32, Math.floor((room * 3) / 5)));
  if (JSON.stringify(msg).length - 2 > maxMsg) {
    const headRoom = Math.floor((maxMsg * 4) / 5);
    const tailRoom = maxMsg - headRoom;
    msg = cutJsonHead(msg, headRoom) + cutJsonTail(msg, tailRoom);
  }
  if (!msg.trim()) return null;

  const earlier = packHistory(before, (pairs) => make(msg, pairs).length <= limit);
  const encoded = make(msg, earlier);
  return encoded.length <= limit ? encoded : null;
}
