import { parseCommand } from "./command-input.js";
import { stripInjectedEverosContext } from "./generic-turn.js";
import fs from "node:fs/promises";
import {
  buildScanFromRaw,
  diskTranscriptFloor,
  emptyScan,
  fileIdentity,
  isCleanupTurn,
  readConversationBeforeFromScan,
  scanToTaggedMessages as genericScanToTagged,
  turnToTaggedMessages as genericTurnToTagged,
} from "./generic-transcript.js";
import { extractText, parseTimestampMs, toEverosTurnMessages } from "./generic-turn.js";

function extractCursorUserQuery(content) {
  const text = extractText(content);
  const match = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  return (match ? match[1] : text.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, "")).trim();
}

/**
 * Parse a real Cursor `agent-transcripts/*.jsonl` file into normalized raw
 * events (including optional compaction markers).
 */
async function readRawEvents(transcriptPath) {
  if (!transcriptPath) return { raw: [], fileId: null, ino: null, baseTs: undefined };
  let text;
  let stat;
  try {
    [text, stat] = await Promise.all([
      fs.readFile(transcriptPath, "utf8"),
      fs.stat(transcriptPath),
    ]);
  } catch {
    return { raw: [], fileId: null, ino: null, baseTs: undefined };
  }
  const baseTs = parseTimestampMs(stat.birthtimeMs) ?? parseTimestampMs(stat.mtimeMs);
  const raw = [];
  let lineIdx = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    lineIdx += 1;
    try {
      const obj = JSON.parse(line);
      const isCompact =
        obj.role === "compaction"
        || obj.type === "compaction"
        || (obj.type === "system" && obj.subtype === "compact_boundary");
      if (isCompact) {
        raw.push({
          role: "compaction",
          id: obj.id ?? obj.uuid ?? `cursor_cmp_${lineIdx}`,
          ts: parseTimestampMs(obj.timestamp),
          summary: obj.summary ?? obj.content ?? obj.message?.content ?? "",
          entryIndex: lineIdx - 1,
        });
        continue;
      }
      const msg = obj.message && typeof obj.message === "object" ? obj.message : obj;
      const role = obj.role ?? msg.role;
      if (!role) continue;
      const rawContent = msg.content ?? obj.content ?? msg.text ?? obj.text ?? "";
      const isUser = String(role).toLowerCase() === "user";
      const content = isUser ? extractCursorUserQuery(rawContent) : rawContent;
      raw.push({
        role,
        content,
        id: obj.id ?? obj.uuid ?? msg.id ?? `cursor_l${lineIdx}`,
        turnId: obj.generation_id ?? obj.turn_id ?? (isUser ? (obj.id ?? obj.uuid ?? msg.id) : undefined),
        ts: parseTimestampMs(obj.timestamp ?? msg.timestamp),
        toolCalls: msg.tool_calls ?? msg.toolCalls ?? obj.tool_calls ?? obj.toolCalls,
        toolCallId: msg.tool_call_id ?? msg.toolCallId ?? obj.tool_call_id ?? obj.toolCallId,
        entryIndex: lineIdx - 1,
      });
    } catch {
      // skip malformed line
    }
  }
  return { raw, fileId: fileIdentity(stat.ino, text), ino: stat.ino, baseTs };
}

export async function scanCompactions(transcriptPath) {
  if (!transcriptPath) return emptyScan();
  const { raw, fileId, ino, baseTs } = await readRawEvents(transcriptPath);
  if (!fileId && raw.length === 0) return emptyScan();
  return buildScanFromRaw(raw, { fileId, ino, baseTs, turnKey: "cursor-history", agentId: "cursor" });
}

export async function scanCompactionsIncremental(transcriptPath) {
  const scan = await scanCompactions(transcriptPath);
  return { scan, nextCursor: null };
}

export function scanToTaggedMessages(scan, opts = {}) {
  return genericScanToTagged(scan, { agentId: "cursor", ...opts });
}

export function turnToTaggedMessages(scan, turnId, opts = {}) {
  return genericTurnToTagged(scan, turnId, { agentId: "cursor", ...opts });
}

export async function transcriptFloor(transcriptPath) {
  return diskTranscriptFloor(transcriptPath, scanCompactions);
}

export async function readConversationBefore(
  transcriptPath,
  { allowedTurns, allowedTurnsPath, maxPairs = 12, scan: preScanned } = {},
) {
  if (!transcriptPath) return [];
  const scan = preScanned ?? await scanCompactions(transcriptPath);
  return readConversationBeforeFromScan(scan, { allowedTurns, allowedTurnsPath, transcriptPath, maxPairs });
}

export async function readAllMessages(transcriptPath, { userId = "user", agentId = "cursor", includeCompactions = "all", emptyCompactionSummary = false } = {}) {
  const scan = await scanCompactions(transcriptPath);
  return scanToTaggedMessages(scan, { userId, agentId, includeCompactions, emptyCompactionSummary }).map((r) => r.message);
}

export async function readLatestTurn(transcriptPath, fallback, { userId = "user", agentId = "cursor", turnKey = "cursor" } = {}) {
  const scan = await scanCompactions(transcriptPath);
  if (scan.lastUserWasCommand || isCleanupTurn(scan, scan.turnOrder?.at(-1))) return [];
  const fromDisk = scanToTaggedMessages(scan, { userId, agentId, includeCompactions: "none" }).map((r) => r.message);
  if (fromDisk.length) {
    let start = fromDisk.length - 1;
    while (start > 0 && fromDisk[start].role !== "user") start--;
    return fromDisk.slice(start);
  }
  if (parseCommand(stripInjectedEverosContext(fallback?.prompt))) return [];
  const synthetic = [];
  if (fallback?.prompt) synthetic.push({ role: "user", content: fallback.prompt, id: fallback.promptId, ts: fallback.ts });
  if (fallback?.response) synthetic.push({ role: "assistant", content: fallback.response, id: fallback.responseId });
  return toEverosTurnMessages(synthetic, { userId, agentId, turnKey, baseTs: fallback?.ts });
}
