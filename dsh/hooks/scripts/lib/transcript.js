import {
  buildScanFromRaw,
  emptyScan,
  memoryTranscriptFloor,
  readConversationBeforeFromScan,
  scanToTaggedMessages as genericScanToTagged,
  turnToTaggedMessages as genericTurnToTagged,
} from "./generic-transcript.js";
import { parseTimestampMs, stableMessageId, toEverosTurnMessages } from "./generic-turn.js";

const turnBuffers = new Map();
const sessionHistory = new Map();

export function pushSessionEventMessage(sessionId, msg) {
  if (!sessionId || !msg) return;
  const stamped = { ...msg, ts: parseTimestampMs(msg.ts) ?? Date.now() };
  const turn = turnBuffers.get(sessionId) ?? [];
  turn.push(stamped);
  if (turn.length > 500) turn.splice(0, turn.length - 500);
  turnBuffers.set(sessionId, turn);

  const hist = sessionHistory.get(sessionId) ?? [];
  hist.push(stamped);
  if (hist.length > 1000) hist.splice(0, hist.length - 1000);
  sessionHistory.set(sessionId, hist);
}

export function recordCompaction(sessionId, { id, ts, summary = "" } = {}) {
  if (!sessionId) return null;
  const hist = sessionHistory.get(sessionId) ?? [];
  const entryIndex = hist.length;
  const stamp = parseTimestampMs(ts) ?? Date.now();
  const cmpId = stableMessageId("cmp", id ?? `dsh:${sessionId}:cmp:${entryIndex}:${stamp}`);
  const record = { role: "compaction", id: cmpId, ts: stamp, summary: String(summary ?? "") };
  hist.push(record);
  if (hist.length > 1000) hist.splice(0, hist.length - 1000);
  sessionHistory.set(sessionId, hist);
  return { id: cmpId, entryIndex, ts: stamp, summary: record.summary };
}

export function drainSessionTurn(sessionId, { userId = "user", agentId = "dsh", turnKey = "turn" } = {}) {
  const list = turnBuffers.get(sessionId) ?? [];
  if (!list.length) return [];
  turnBuffers.set(sessionId, []);
  return toEverosTurnMessages(list, { userId, agentId, turnKey });
}

export function clearTurnBuffer(sessionId) {
  turnBuffers.delete(sessionId);
}

export function clearSessionEvents(sessionId) {
  turnBuffers.delete(sessionId);
  sessionHistory.delete(sessionId);
}

export async function scanCompactions(sessionKey) {
  if (!sessionKey) return emptyScan();
  const list = sessionHistory.get(sessionKey) ?? [];
  return buildScanFromRaw(list, {
    fileId: `mem:dsh:${sessionKey}`,
    turnKey: "dsh-sync",
    agentId: "dsh",
  });
}

export async function scanCompactionsIncremental(sessionKey) {
  const scan = await scanCompactions(sessionKey);
  return { scan, nextCursor: null };
}

export function scanToTaggedMessages(scan, opts = {}) {
  return genericScanToTagged(scan, { agentId: "dsh", ...opts });
}

export function turnToTaggedMessages(scan, turnId, opts = {}) {
  return genericTurnToTagged(scan, turnId, { agentId: "dsh", ...opts });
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
  { userId = "user", agentId = "dsh", includeCompactions = "all", emptyCompactionSummary = false } = {},
) {
  const scan = await scanCompactions(sessionKey);
  return scanToTaggedMessages(scan, { userId, agentId, includeCompactions, emptyCompactionSummary }).map((r) => r.message);
}
