// WorkBuddy Desktop stores authored messages, tool traffic and host context
// in one JSONL file. Keep physical positions for the shared privacy checks.
import { open } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { toolCall, toolOutput } from "../desktop/tool-events.js";
import {
  parseCommand, setupRequest, hasMemoryCleanupCall, isSetupMessage, extractText, stripInjectedEverosContext,
  buildScanFromRaw, diskTranscriptFloor, fileIdentity, readConversationBeforeFromScan,
  TRANSCRIPT_READ_ATTEMPTS, TRANSCRIPT_READ_DELAY_MS,
} from "./shared.js";

export { scanToTaggedMessages, turnToTaggedMessages } from "./shared.js";

export function userText(text) {
  const query = /<user_query>([\s\S]*?)<\/user_query>/i.exec(text);
  if (query) return query[1].trim();
  return /<system-reminder\b|<user_query\b/i.test(text) ? "" : text.trim();
}

// Retain the prompt boundary even when its content cannot be captured.
// Otherwise a Stop after a control command can replay the preceding turn.
export function parseTranscript(text, { inspect, filterSetup } = {}) {
  const rows = [];
  const calls = new Map();
  let sessionId;
  let start = 0;
  let skip = true;
  for (const [entryIndex, line] of text.split("\n").entries()) {
    let row;
    if (!line.trim()) continue;
    try { row = JSON.parse(line); } catch {
      if (inspect) throw new Error("Malformed WorkBuddy transcript.");
      continue;
    }
    if (row?.isSidechain === true) continue;
    inspect?.(row);
    if (row?.type === "function_call" || row?.type === "function_call_result") {
      if (skip || (sessionId && row.sessionId && sessionId !== row.sessionId)) continue;
      const prior = calls.get(row.callId);
      if (row.type === "function_call") {
        const call = toolCall(row);
        if (call?.privateTurn) {
          rows.length = start;
          rows.push({ role: "ignored", entryIndex });
          skip = true;
        } else if (call && !prior) {
          calls.set(call.id, { ...call, hostName: row.name, sessionId: row.sessionId });
          rows.push({ id: "wb-call:" + rows[start].id + ":" + call.id, role: "assistant", ts: row.timestamp,
            toolCalls: [{ id: call.id, name: call.name, arguments: call.arguments }], entryIndex });
        }
      } else if (prior && !prior.done && (!row.name || row.name === prior.hostName) &&
          (!row.sessionId || !prior.sessionId || row.sessionId === prior.sessionId)) {
        prior.done = true;
        rows.push({ id: "wb-result:" + rows[start].id + ":" + prior.id, role: "tool", ts: row.timestamp,
          toolCallId: prior.id, content: toolOutput(row, prior), entryIndex });
      }
      continue;
    }
    if (row?.type !== "message" || !["user", "assistant"].includes(row.role)) continue;
    const raw = extractText(row.content);
    const content = row.role === "user" ? stripInjectedEverosContext(userText(raw)) : raw;
    if (row.role === "user") {
      start = rows.length;
      sessionId = row.sessionId;
      calls.clear();
      skip = !row.id || !content || Boolean(parseCommand(content)) || setupRequest(content, filterSetup);
      if (skip) rows.push({ role: "ignored", entryIndex });
    }
    if (skip) continue;
    if (isSetupMessage({ content }) || hasMemoryCleanupCall(row)) {
      rows.length = start;
      rows.push({ role: "ignored", entryIndex });
      skip = true;
      continue;
    }
    if (row.id && content) rows.push({ id: row.id, role: row.role, ts: row.timestamp, content, entryIndex });
  }
  return rows;
}

export function lastPromptId(rows) {
  return rows.findLast(row => row.role === "user" || row.role === "ignored")?.id;
}

async function snapshot(file) {
  try {
    const handle = await open(file, "r");
    try {
      const stat = await handle.stat();
      const text = await handle.readFile("utf8");
      return { rows: parseTranscript(text), fileId: fileIdentity(stat.ino, text), ino: stat.ino, baseTs: stat.birthtimeMs };
    } finally { await handle.close(); }
  } catch { return { rows: [] }; }
}

export async function readTurn(file, promptId) {
  for (let attempt = 0; attempt < TRANSCRIPT_READ_ATTEMPTS; attempt++) {
    const { rows } = await snapshot(file);
    if (lastPromptId(rows) !== promptId) return [];
    const last = rows.at(-1);
    if (last?.role === "assistant" && !last.toolCalls) return rows.slice(rows.findLastIndex(r => r.role === "user"));
    if (attempt + 1 < TRANSCRIPT_READ_ATTEMPTS) await sleep(TRANSCRIPT_READ_DELAY_MS);
  }
  return [];
}

export async function scanCompactions(file) {
  const { rows, ...metadata } = await snapshot(file);
  return buildScanFromRaw(rows, { ...metadata, turnKey: "workbuddy" });
}

export async function scanCompactionsIncremental(file) {
  return { scan: await scanCompactions(file), nextCursor: null };
}

export async function transcriptFloor(file) {
  return diskTranscriptFloor(file, scanCompactions);
}

export async function readConversationBefore(file, options = {}) {
  const scan = options.scan ?? await scanCompactions(file);
  return readConversationBeforeFromScan(scan, { ...options, transcriptPath: file });
}
