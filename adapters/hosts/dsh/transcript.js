import {
  buildScanFromRaw,
  emptyScan,
  memoryTranscriptFloor,
  readConversationBeforeFromScan,
  scanToTaggedMessages as genericScanToTagged,
  turnToTaggedMessages as genericTurnToTagged,
} from "../generic/generic-transcript.js";
import { extractText, parseTimestampMs, stableMessageId, stripInjectedEverosContext, toEverosTurnMessages } from "../generic/generic-turn.js";
import { parseCommand } from "../../../core/tools/command-input.js";

const turnBuffers = new Map();
const sessionHistory = new Map();
const historyReaders = new Map();
const historyPositions = new Map();

/** The host owns durable history, including messages written while upload was off. */
export function setSessionHistoryReader(sessionId, read) {
  historyReaders.set(sessionId, read);
}

/** Project the host's complete raw log without uploading command or synthetic turns. */
export function sessionEventsToHistory(events) {
  const rows = [];
  let commandTurn = false;
  let turnId = null;
  for (const event of events) {
    const data = event.data ?? {};
    const entryIndex = event.seq;
    const common = { entryIndex, ts: event.time ?? event.ts };
    if (event.type === "user/message") {
      const msg = data.message ?? data;
      const source = typeof msg.source === "string" ? msg.source : msg.source?.kind;
      if (source && source !== "human" && source !== "user") continue;
      const content = stripInjectedEverosContext(extractText(msg.content));
      commandTurn = Boolean(parseCommand(content));
      if (!content || commandTurn || /^<system-reminder>/i.test(content)) continue;
      const id = msg.id ?? event.id ?? `seq_${event.seq}`;
      turnId = id;
      rows.push({ ...common, role: "user", id, turnId, content });
    } else if ((event.type === "assistant/message" || event.type === "tool/result") && !commandTurn) {
      const msg = data.message ?? data;
      rows.push({
        ...common, role: event.type === "assistant/message" ? "assistant" : "tool",
        id: msg.id ?? event.id ?? `seq_${event.seq}`, turnId,
        content: msg.content ?? "", toolCalls: msg.tool_calls ?? msg.toolCalls,
        toolCallId: msg.toolCallId ?? msg.callId ?? msg.tool_call_id,
      });
    } else if (
      event.type === "compaction/summary"
      || event.type === "session/compacted"
      || event.type === "context/compacted"
      || event.type === "compaction"
    ) {
      rows.push({
        ...common,
        role: "compaction",
        id: data.compactionId ?? data.id ?? event.id ?? `seq_${event.seq}`,
        summary: extractText(data.summary ?? data.content ?? ""),
      });
    }
  }
  return rows;
}

export function pushSessionEventMessage(sessionId, msg) {
  if (!sessionId || !msg) return;
  const entryIndex = Number.isInteger(msg.entryIndex) ? msg.entryIndex : (historyPositions.get(sessionId) ?? -1) + 1;
  historyPositions.set(sessionId, entryIndex);
  const stamped = { ...msg, entryIndex, ts: parseTimestampMs(msg.ts) ?? Date.now() };
  const turn = turnBuffers.get(sessionId) ?? [];
  turn.push(stamped);
  if (turn.length > 500) turn.splice(0, turn.length - 500);
  turnBuffers.set(sessionId, turn);

  const hist = sessionHistory.get(sessionId) ?? [];
  hist.push(stamped);
  if (hist.length > 1000) hist.splice(0, hist.length - 1000);
  sessionHistory.set(sessionId, hist);
}

export function recordCompaction(sessionId, { id, entryIndex: hostIndex, ts, summary = "" } = {}) {
  if (!sessionId) return null;
  const hist = sessionHistory.get(sessionId) ?? [];
  const entryIndex = Number.isInteger(hostIndex) ? hostIndex : (historyPositions.get(sessionId) ?? -1) + 1;
  historyPositions.set(sessionId, entryIndex);
  const stamp = parseTimestampMs(ts) ?? Date.now();
  const cmpId = stableMessageId("cmp", id ?? `dsh:${sessionId}:cmp:${entryIndex}:${stamp}`);
  const record = { role: "compaction", id: cmpId, entryIndex, ts: stamp, summary: extractText(summary) };
  hist.push(record);
  if (hist.length > 1000) hist.splice(0, hist.length - 1000);
  sessionHistory.set(sessionId, hist);
  return { id: cmpId, entryIndex, ts: stamp, summary: record.summary };
}

export function takeSessionTurn(sessionId) {
  const list = turnBuffers.get(sessionId) ?? [];
  turnBuffers.delete(sessionId);
  return ({ userId = "user", agentId = "dsh", turnKey = "turn" } = {}) =>
    toEverosTurnMessages(list, { userId, agentId, turnKey });
}

export function drainSessionTurn(sessionId, options) {
  return takeSessionTurn(sessionId)(options);
}

export function clearTurnBuffer(sessionId) {
  turnBuffers.delete(sessionId);
}

export function clearSessionEvents(sessionId) {
  turnBuffers.delete(sessionId);
  sessionHistory.delete(sessionId);
  historyReaders.delete(sessionId);
  historyPositions.delete(sessionId);
}

export async function scanCompactions(sessionKey) {
  if (!sessionKey) return emptyScan();
  const reader = historyReaders.get(sessionKey);
  const snapshot = reader ? await reader() : null;
  if (reader && (!snapshot || !Array.isArray(snapshot.events))) {
    throw new Error("DSH did not return a complete session history snapshot");
  }
  const list = snapshot ? sessionEventsToHistory(snapshot.events) : (sessionHistory.get(sessionKey) ?? []);
  const scan = buildScanFromRaw(list, {
    fileId: `mem:dsh:${sessionKey}`,
    turnKey: "dsh-sync",
    agentId: "dsh",
  });
  // Commands and other non-message events still advance the privacy floor.
  if (snapshot) scan.lastEntryIndex = snapshot.events.at(-1)?.seq ?? -1;
  return scan;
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
