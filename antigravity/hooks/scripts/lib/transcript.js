import { parseCommand } from "./command-input.js";
import { stripInjectedEverosContext } from "./generic-turn.js";
import fs from "node:fs/promises";
import path from "node:path";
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
import { parseTimestampMs, toEverosTurnMessages } from "./generic-turn.js";

function extractAgyUserRequest(rawText) {
  const text = String(rawText ?? "");
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (match ? match[1] : text).trim();
}

function extractAgyContextSummary(rawText) {
  const text = String(rawText ?? "");
  const match = text.match(/<CONTEXT_SUMMARY>\s*([\s\S]*?)\s*<\/CONTEXT_SUMMARY>/i);
  return match ? match[1].trim() : null;
}

/**
 * Extract the clean progress summary from a real Antigravity `CHECKPOINT`
 * record. Real Antigravity checkpoints wrap the progress summary inside
 * `<summary>...</summary>` surrounded by `# Resuming from a compaction`
 * boilerplate, `# User Requests`, `# Artifacts`, and `# Conversation Logs`.
 */
export function extractAgyCompactionSummary(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) return "";
  const ctxSummary = extractAgyContextSummary(text);
  if (ctxSummary !== null) return ctxSummary;

  const summaryTag = text.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/i);
  if (summaryTag && summaryTag[1].trim()) return summaryTag[1].trim();

  // Fallback when `<summary>` is absent or truncated before closing tag:
  // strip standard Antigravity compaction header and Conversation Logs footer.
  let cleaned = text.replace(
    /^#\s*Resuming from a compaction[\s\S]*?(?:This summary was generated at[^\n]*\n+|\n{2,})/i,
    "",
  );
  cleaned = cleaned.replace(/\n#\s*Conversation Logs[\s\S]*$/i, "");
  const openSummary = cleaned.match(/<summary>\s*([\s\S]*)$/i);
  if (openSummary && openSummary[1].trim()) return openSummary[1].trim();
  return cleaned.trim() || text;
}

function isRowTruncated(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.length > 0) return true;
  return false;
}

async function loadFullRowIndex(transcriptPath) {
  if (!transcriptPath || path.basename(transcriptPath) !== "transcript.jsonl") return null;
  const fullPath = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
  let fullText;
  try {
    fullText = await fs.readFile(fullPath, "utf8");
  } catch {
    return null;
  }
  const byStep = new Map();
  const byLine = new Map();
  let lineIdx = 0;
  for (const line of fullText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const idx = lineIdx;
    lineIdx += 1;
    try {
      const obj = JSON.parse(line);
      byLine.set(idx, obj);
      if (obj.step_index !== undefined && obj.step_index !== null) {
        byStep.set(String(obj.step_index), obj);
      }
    } catch {
      // skip malformed line in full transcript
    }
  }
  return { byStep, byLine };
}

/**
 * Parse Antigravity's real `transcript.jsonl` into normalized raw events:
 * - Transparently resolves `truncated_fields` rows from sibling
 *   `transcript_full.jsonl` when present so truncated `USER_INPUT`,
 *   `CHECKPOINT`, and tool outputs are preserved intact.
 * - `type: "USER_INPUT"` -> user turn (plus compaction when carrying `<CONTEXT_SUMMARY>`)
 * - `type: "CHECKPOINT"` / `"CONTEXT_SUMMARY"` / `role: "compaction"` -> compaction boundary
 * - `type: "PLANNER_RESPONSE"` -> assistant reply + `tool_calls`
 * - `type: "GENERIC"` -> tool results paired with prior `PLANNER_RESPONSE` tool calls
 * - `type: "SYSTEM_MESSAGE"` -> hook-injected context (skipped)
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
  const parsedLines = [];
  let needsFull = false;
  let lineIdx = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const idx = lineIdx;
    lineIdx += 1;
    try {
      const obj = JSON.parse(line);
      if (isRowTruncated(obj)) needsFull = true;
      parsedLines.push({ idx, obj });
    } catch {
      // skip malformed line
    }
  }

  const fullIndex = needsFull ? await loadFullRowIndex(transcriptPath) : null;
  const raw = [];
  const pendingToolCallIds = [];

  for (const row of parsedLines) {
    let obj = row.obj;
    if (fullIndex && isRowTruncated(obj)) {
      const fullObj =
        (obj.step_index !== undefined && obj.step_index !== null
          ? fullIndex.byStep.get(String(obj.step_index))
          : undefined) ?? fullIndex.byLine.get(row.idx);
      if (fullObj && typeof fullObj === "object") obj = fullObj;
    }

    // Reserve two integer slots per line so a USER_INPUT carrying both a
    // compaction summary and a user request never share the same entryIndex.
    const entryIndex = row.idx * 2;
    const ts = parseTimestampMs(obj.created_at ?? obj.timestamp);
    const stepId = obj.step_index !== undefined ? `step_${obj.step_index}` : (obj.id ?? obj.stepId ?? `agy_l${row.idx + 1}`);

    if (obj.type === "SYSTEM_MESSAGE") continue;

    if (obj.type === "CHECKPOINT" || obj.type === "CONTEXT_SUMMARY" || obj.role === "compaction") {
      pendingToolCallIds.length = 0;
      const summary = extractAgyCompactionSummary(obj.content ?? obj.summary ?? "");
      raw.push({ role: "compaction", id: `cmp_${stepId}`, ts, summary, entryIndex });
      continue;
    }

    if (obj.type === "USER_INPUT") {
      pendingToolCallIds.length = 0;
      const ctxSummary = extractAgyContextSummary(obj.content);
      if (ctxSummary !== null) {
        raw.push({ role: "compaction", id: `cmp_${stepId}`, ts, summary: ctxSummary, entryIndex });
        const userAfter = extractAgyUserRequest(obj.content);
        if (userAfter && userAfter !== String(obj.content ?? "").trim()) {
          raw.push({ role: "user", content: userAfter, id: stepId, turnId: stepId, ts, entryIndex: entryIndex + 1 });
        }
        continue;
      }
      const prompt = extractAgyUserRequest(obj.content);
      if (prompt) raw.push({ role: "user", content: prompt, id: stepId, turnId: stepId, ts, entryIndex });
      continue;
    }

    if (obj.type === "PLANNER_RESPONSE") {
      const calls = Array.isArray(obj.tool_calls)
        ? obj.tool_calls
            .filter((tc) => tc && tc.name)
            .map((tc, idx) => {
              const callId = String(tc.id ?? `${stepId}_tc_${idx}`);
              pendingToolCallIds.push(callId);
              return {
                id: callId,
                name: tc.name,
                arguments: tc.args ?? tc.arguments ?? {},
              };
            })
        : [];
      const content = typeof obj.content === "string" ? obj.content : "";
      if (content.trim() || calls.length) {
        raw.push({ role: "assistant", content, id: stepId, ts, toolCalls: calls, entryIndex });
      }
      continue;
    }

    if (obj.type === "GENERIC") {
      if (pendingToolCallIds.length && typeof obj.content === "string" && obj.content.trim()) {
        const toolCallId = pendingToolCallIds.shift();
        raw.push({ role: "tool", content: obj.content, toolCallId, id: stepId, ts, entryIndex });
      }
      continue;
    }

    if (obj.role && obj.content !== undefined) {
      raw.push({
        role: obj.role,
        content: obj.content,
        id: stepId,
        turnId: String(obj.role).toLowerCase() === "user" ? stepId : undefined,
        ts,
        toolCalls: obj.tool_calls ?? obj.toolCalls,
        toolCallId: obj.tool_call_id ?? obj.toolCallId,
        entryIndex,
      });
      continue;
    }
    if (obj.userInput?.userResponse || obj.userMessage) {
      raw.push({
        role: "user",
        content: obj.userInput?.userResponse ?? obj.userMessage,
        id: stepId,
        turnId: stepId,
        ts,
        entryIndex,
      });
      continue;
    }
    if (obj.plannerResponse?.response || obj.plannerResponse?.modifiedResponse) {
      raw.push({
        role: "assistant",
        content: obj.plannerResponse.modifiedResponse ?? obj.plannerResponse.response,
        id: stepId,
        ts,
        entryIndex,
      });
    }
  }
  return { raw, fileId: fileIdentity(stat.ino, text), ino: stat.ino, baseTs };
}

export async function scanCompactions(transcriptPath) {
  if (!transcriptPath) return emptyScan();
  const { raw, fileId, ino, baseTs } = await readRawEvents(transcriptPath);
  if (!fileId && raw.length === 0) return emptyScan();
  return buildScanFromRaw(raw, { fileId, ino, baseTs, turnKey: "agy-history", agentId: "antigravity" });
}

export async function scanCompactionsIncremental(transcriptPath) {
  const scan = await scanCompactions(transcriptPath);
  return { scan, nextCursor: null };
}

export function scanToTaggedMessages(scan, opts = {}) {
  return genericScanToTagged(scan, { agentId: "antigravity", ...opts });
}

export function turnToTaggedMessages(scan, turnId, opts = {}) {
  return genericTurnToTagged(scan, turnId, { agentId: "antigravity", ...opts });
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

export async function readAllMessages(transcriptPath, { userId = "user", agentId = "antigravity", includeCompactions = "all", emptyCompactionSummary = false } = {}) {
  const scan = await scanCompactions(transcriptPath);
  return scanToTaggedMessages(scan, { userId, agentId, includeCompactions, emptyCompactionSummary }).map((r) => r.message);
}

export async function readLatestTurn(transcriptPath, fallback, { userId = "user", agentId = "antigravity", turnKey = "agy" } = {}) {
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
