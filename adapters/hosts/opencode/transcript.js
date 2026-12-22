import {
  buildScanFromRaw,
  emptyScan,
  memoryTranscriptFloor,
  readConversationBeforeFromScan,
  scanToTaggedMessages as genericScanToTagged,
  turnToTaggedMessages as genericTurnToTagged,
} from "../generic/generic-transcript.js";
import { parseTimestampMs, stableMessageId, toEverosTurnMessages } from "../generic/generic-turn.js";

const turnBuffers = new Map();
const sessionHistory = new Map();

function upsertMessage(map, sessionId, msg, maxLen) {
  const list = map.get(sessionId) ?? [];
  const stamped = { ...msg, ts: parseTimestampMs(msg.ts) ?? Date.now() };
  if (stamped.id) {
    const idx = list.findIndex((item) => item.id === stamped.id);
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...stamped, entryIndex: list[idx].entryIndex, ts: list[idx].ts ?? stamped.ts };
      map.set(sessionId, list);
      return;
    }
  }
  stamped.entryIndex ??= (list.at(-1)?.entryIndex ?? -1) + 1;
  list.push(stamped);
  if (list.length > maxLen) list.splice(0, list.length - maxLen);
  map.set(sessionId, list);
}

export function recordSessionMessage(sessionId, msg) {
  if (!sessionId || !msg) return;
  upsertMessage(turnBuffers, sessionId, msg, 400);
  upsertMessage(sessionHistory, sessionId, msg, 1000);
}

export function recordHistoryMessages(sessionId, msgs) {
  if (!sessionId || !Array.isArray(msgs)) return;
  for (const msg of msgs) {
    if (msg) upsertMessage(sessionHistory, sessionId, msg, 1000);
  }
}

/** A host history response is complete; the live buffer's cap must not truncate it. */
export function replaceHistoryMessages(sessionId, msgs) {
  if (!sessionId || !Array.isArray(msgs)) throw new Error("OpenCode history must be an array");
  sessionHistory.set(sessionId, msgs.map((msg, entryIndex) => ({ ...msg, entryIndex })));
}

export function recordCompaction(sessionId, { id, ts, summary = "" } = {}) {
  if (!sessionId) return null;
  const list = sessionHistory.get(sessionId) ?? [];
  const entryIndex = (list.at(-1)?.entryIndex ?? -1) + 1;
  const stamp = parseTimestampMs(ts) ?? Date.now();
  const cmpId = stableMessageId("cmp", id ?? `opencode:${sessionId}:cmp:${entryIndex}:${stamp}`);
  const record = { role: "compaction", id: cmpId, ts: stamp, summary: String(summary ?? "") };
  upsertMessage(sessionHistory, sessionId, record, 1000);
  return { id: cmpId, entryIndex, ts: stamp, summary: record.summary };
}

export function drainTurnMessages(sessionId, { userId = "user", agentId = "opencode", turnKey = "turn" } = {}) {
  const list = turnBuffers.get(sessionId) ?? [];
  if (!list.length) return [];
  turnBuffers.set(sessionId, []);
  return toEverosTurnMessages(list, { userId, agentId, turnKey });
}

export function clearTurnBuffer(sessionId) {
  turnBuffers.delete(sessionId);
}

export function clearSessionBuffer(sessionId) {
  turnBuffers.delete(sessionId);
  sessionHistory.delete(sessionId);
}

export async function scanCompactions(sessionKey) {
  if (!sessionKey) return emptyScan();
  const list = sessionHistory.get(sessionKey) ?? [];
  return buildScanFromRaw(list, {
    fileId: `mem:opencode:${sessionKey}`,
    turnKey: "opencode-sync",
    agentId: "opencode",
  });
}

export async function scanCompactionsIncremental(sessionKey) {
  const scan = await scanCompactions(sessionKey);
  return { scan, nextCursor: null };
}

export function scanToTaggedMessages(scan, opts = {}) {
  return genericScanToTagged(scan, { agentId: "opencode", ...opts });
}

export function turnToTaggedMessages(scan, turnId, opts = {}) {
  return genericTurnToTagged(scan, turnId, { agentId: "opencode", ...opts });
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
  { userId = "user", agentId = "opencode", includeCompactions = "all", emptyCompactionSummary = false } = {},
) {
  const scan = await scanCompactions(sessionKey);
  return scanToTaggedMessages(scan, { userId, agentId, includeCompactions, emptyCompactionSummary }).map((r) => r.message);
}
