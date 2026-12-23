import crypto from "node:crypto";
import {
  buildScanFromRaw,
  emptyScan,
  memoryTranscriptFloor,
  readConversationBeforeFromScan,
  scanToTaggedMessages as genericScanToTagged,
  turnToTaggedMessages as genericTurnToTagged,
} from "../generic/generic-transcript.js";
import { parseTimestampMs, stableMessageId } from "../generic/generic-turn.js";

const historyBySession = new Map();
const lastTurnBySession = new Map();
const turnSeqBySession = new Map();

/** Replace the live cache with Pi's complete current branch, including off periods. */
export function replaceHostBranch(sessionId, entries, aliases = new Map()) {
  if (!Array.isArray(entries)) throw new Error("Pi session history is unavailable");
  const rows = entries.map((entry, entryIndex) => {
    const ts = parseTimestampMs(entry.message?.timestamp ?? entry.timestamp);
    if (!entry.id || ts === undefined) throw new Error("Pi history has no stable entry identity or timestamp");
    if (entry.type === "message") {
      const message = entry.message;
      const original = aliases.get(entry.id);
      return { ...message, id: original?.message_id ?? entry.id, ts, entryIndex,
        ...(original ? { uploadTimestamp: original.timestamp } : {}),
        turnId: message.role === "user" ? entry.id : undefined };
    }
    if (entry.type === "compaction") return { role: "compaction", id: entry.id, ts, entryIndex, summary: entry.summary ?? "" };
    return { role: "ignored", id: entry.id, ts, entryIndex };
  });
  historyBySession.set(sessionId, rows);
  return rows;
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
  return out;
}

function turnSignature(messages) {
  const payload = JSON.stringify(messages.map(canonicalize));
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

function hasStableIdentity(messages) {
  return messages.some(
    (m) => (m?.id !== undefined && m?.id !== null && m?.id !== "")
      || parseTimestampMs(m?.ts ?? m?.timestamp) != null,
  );
}

/**
 * Record a completed Pi turn and return `{ stamped, turnKey, duplicate }`.
 * - Deduplicates consecutive identical `agent_end` retries ONLY when messages
 *   carry explicit IDs/timestamps, using a full canonical SHA-256 over roles,
 *   full content, tool calls/args, IDs, and timestamps so distinct turns with
 *   matching short text (e.g. "continue" -> "Done.") are never dropped.
 * - Each turn receives a deterministic `turnKey` shared identically between
 *   `agent_end` and `readAllMessages` (`/everos sync`).
 */
export function rememberTurn(sessionId, messages, { turnId = null } = {}) {
  if (!sessionId || !Array.isArray(messages) || !messages.length) {
    return { stamped: [], turnKey: `${sessionId}:empty`, duplicate: true };
  }
  const sig = turnSignature(messages);
  const stable = hasStableIdentity(messages);
  const previous = lastTurnBySession.get(sessionId);
  if (stable && previous?.sig === sig) {
    // The callback can repeat after an unsuccessful write. Keep the original
    // IDs and timestamps without duplicating the local history. Only the core
    // knows how much of this turn reached the engine.
    const history = historyBySession.get(sessionId) ?? [];
    const stamped = previous.turnId === turnId && history.at(-1)?.id === previous.tail
      ? history.slice(-messages.length) : [];
    return { stamped, turnKey: previous.turnKey, duplicate: true };
  }
  lastTurnBySession.delete(sessionId);
  const seq = (turnSeqBySession.get(sessionId) ?? 0) + 1;
  turnSeqBySession.set(sessionId, seq);
  const base = Date.now();
  const anchorTs = parseTimestampMs(messages[0]?.ts ?? messages[0]?.timestamp) ?? base;
  const turnKey = stable
    ? `${sessionId}:${anchorTs}:${sig}`
    : `${sessionId}:${anchorTs}:${seq}:${sig}`;
  // The generic scanner converts one event at a time. Pin missing IDs
  // before capture so history sync retains them across buffer trimming.
  const list = historyBySession.get(sessionId) ?? [];
  let ts = list.at(-1)?.ts ?? 0;
  const stamped = messages.map((m, idx) => {
    ts = Math.max(ts + 1, parseTimestampMs(m?.ts ?? m?.timestamp) ?? base + idx);
    return {
      ...m,
      id: m?.id || stableMessageId("pi", `${turnKey}:${idx}`),
      turnId: turnId ?? turnKey,
      ts,
    };
  });
  list.push(...stamped);
  if (list.length > 500) list.splice(0, list.length - 500);
  historyBySession.set(sessionId, list);
  if (stable && stamped.length <= list.length) {
    lastTurnBySession.set(sessionId, { sig, turnKey, turnId, tail: stamped.at(-1).id });
  }
  return { stamped, turnKey, duplicate: false };
}

export function recordCompaction(sessionId, { id, ts, summary = "" } = {}) {
  if (!sessionId) return null;
  const list = historyBySession.get(sessionId) ?? [];
  const entryIndex = list.length;
  // Normalize before uploading so a same-tick checkpoint replays identically.
  const stamp = Math.max((list.at(-1)?.ts ?? 0) + 1, parseTimestampMs(ts) ?? Date.now());
  const cmpId = stableMessageId("cmp", id ?? `pi:${sessionId}:cmp:${entryIndex}:${stamp}`);
  const record = { role: "compaction", id: cmpId, ts: stamp, summary: String(summary ?? "") };
  list.push(record);
  if (list.length > 500) list.splice(0, list.length - 500);
  historyBySession.set(sessionId, list);
  return { id: cmpId, entryIndex, ts: stamp, summary: record.summary };
}

export function clearSessionHistory(sessionId) {
  historyBySession.delete(sessionId);
  lastTurnBySession.delete(sessionId);
  turnSeqBySession.delete(sessionId);
}

export async function scanCompactions(sessionKey) {
  if (!sessionKey) return emptyScan();
  const list = historyBySession.get(sessionKey) ?? [];
  const scan = buildScanFromRaw(list, {
    fileId: `mem:pi:${sessionKey}`,
    turnKey: "pi-sync",
    agentId: "pi",
  });
  scan.uploadTimestamps = new Map(list.filter((row) => row.uploadTimestamp !== undefined).map((row) => [row.entryIndex, row.uploadTimestamp]));
  return scan;
}

export async function scanCompactionsIncremental(sessionKey) {
  const scan = await scanCompactions(sessionKey);
  return { scan, nextCursor: null };
}

export function scanToTaggedMessages(scan, opts = {}) {
  return preserveUploadTimestamps(scan, genericScanToTagged(scan, { agentId: "pi", ...opts }));
}

export function turnToTaggedMessages(scan, turnId, opts = {}) {
  return preserveUploadTimestamps(scan, genericTurnToTagged(scan, turnId, { agentId: "pi", ...opts }));
}

function preserveUploadTimestamps(scan, tagged) {
  return tagged.map((row) => scan.uploadTimestamps?.has(row.entryIndex)
    ? { ...row, message: { ...row.message, timestamp: scan.uploadTimestamps.get(row.entryIndex) } } : row);
}

export async function transcriptFloor(sessionKey) {
  const scan = await scanCompactions(sessionKey);
  return memoryTranscriptFloor(sessionKey, scan);
}

export async function readConversationBefore(
  sessionKey,
  { allowedTurns, allowedTurnsPath, maxPairs = 12, scan: preScanned } = {},
) {
  if (!sessionKey) return [];
  const scan = preScanned ?? await scanCompactions(sessionKey);
  return readConversationBeforeFromScan(scan, { allowedTurns, allowedTurnsPath, transcriptPath: sessionKey, maxPairs });
}

export async function readAllMessages(
  sessionKey,
  { userId = "user", agentId = "pi", includeCompactions = "all", emptyCompactionSummary = false } = {},
) {
  const scan = await scanCompactions(sessionKey);
  return scanToTaggedMessages(scan, { userId, agentId, includeCompactions, emptyCompactionSummary }).map((r) => r.message);
}
