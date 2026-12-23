import { hasMemoryCleanupCall, isSetupMessage, redactInviteCodes } from "#everos/credentials";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  MESSAGE_ID_MAX_LEN,
  TOOL_RESULT_MAX_CHARS,
  TRANSCRIPT_READ_ATTEMPTS,
  TRANSCRIPT_READ_DELAY_MS,
} from "../../../ports/constants.js";
import { stripInjectedMemory } from "../common/render.js";
import { stripHostWrappers } from "../../../core/memory/query.js";
import { parseHistoryCommand as parseCommand, setupRequest } from "../../../core/tools/command-input.js";

export function parseTranscript(text) {
  const entries = [];
  for (const line of String(text ?? "").split("\n")) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A half-written last line is normal while the host is still flushing.
    }
  }
  return entries;
}

/**
 * Detect Claude Code subagent transcripts even when a host version omits
 * `agent_id` on hook stdin: either the transcript's immediate parent directory
 * is `subagents`, its filename matches `agent-*.jsonl`, or its first record
 * carrying `isSidechain` (or first user/assistant record) marks `isSidechain: true`.
 */
export async function isSubagentTranscript(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  const normalized = filePath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  const parentDir = path.posix.basename(path.posix.dirname(normalized));
  if (/^agent-[^/]+\.jsonl$/i.test(base) || parentDir.toLowerCase() === "subagents") {
    return true;
  }
  let handle;
  try {
    handle = await fs.open(filePath, "r");
    const chunk = Buffer.allocUnsafe(8192);
    const pieces = [];
    let pos = 0;
    const maxBytes = 65536;
    while (pos < maxBytes) {
      const toRead = Math.min(chunk.length, maxBytes - pos);
      const { bytesRead } = await handle.read(chunk, 0, toRead, pos);
      if (bytesRead <= 0) break;
      pieces.push(Buffer.from(chunk.subarray(0, bytesRead)));
      pos += bytesRead;
    }
    const text = Buffer.concat(pieces).toString("utf8").replace(/^\uFEFF/, "");
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || typeof row !== "object") continue;
      if (typeof row.isSidechain === "boolean") {
        return row.isSidechain === true;
      }
      if (row.type === "user" || row.type === "assistant") {
        return row.isSidechain === true;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Every entry belonging to one turn repeats the same promptId - the opening user
 * entry, each tool-result carrier, each injected meta entry. Assistant entries
 * carry none, so they are picked up by position.
 *
 * The slice runs from the FIRST entry with this promptId to the entry before the
 * next DIFFERENT promptId (preserving mid-turn compactions and replies that
 * follow them inside the same promptId). Subagent traffic is dropped throughout.
 */
export function sliceTurn(entries, promptId) {
  const start = entries.findIndex((e) => e?.promptId === promptId && e?.isSidechain !== true);
  if (start === -1) return [];
  let end = entries.length;
  for (let i = start + 1; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry?.isSidechain === true) continue;
    const id = entry?.promptId;
    if (id !== undefined && id !== null && id !== promptId) { end = i; break; }
  }
  return entries.slice(start, end).filter((e) => e?.isSidechain !== true);
}

export function truncateMiddle(text, max, headRatio = 0.7) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const head = Math.floor(max * headRatio);
  const tail = max - head;
  const cut = s.length - max;
  return `${s.slice(0, head)}\n[... trimmed ${cut} chars by the EverOS plugin ...]\n${s.slice(s.length - tail)}`;
}

function blocksOf(entry) {
  const content = entry?.message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function textOf(blocks) {
  return blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n\n")
    .trim();
}

function toolResultText(block) {
  const raw = block?.content;
  let text;
  if (typeof raw === "string") {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .map((b) => {
        if (typeof b === "string") return b;
        if (typeof b?.text === "string" && b.text !== "") return b.text;
        return b?.type ? `[${b.type}]` : "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  } else {
    text = "";
  }
  const flagged = block?.is_error ? `[tool error] ${text}` : text;
  return truncateMiddle(flagged, TOOL_RESULT_MAX_CHARS);
}

function millis(entry, previous) {
  const parsed = Date.parse(entry?.timestamp ?? "");
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return previous + 1;
}

function messageId(role, entryId) {
  return typeof entryId === "string" && entryId !== "" ? { message_id: `${role}:${entryId}`.slice(0, MESSAGE_ID_MAX_LEN) } : {};
}

function firstMillis(entries) {
  for (const entry of entries) {
    const parsed = Date.parse(entry?.timestamp ?? "");
    if (Number.isFinite(parsed) && parsed > 0) return parsed - 1;
  }
  return Date.now();
}

function compactionId(entry, entryIndex) {
  if (typeof entry?.uuid === "string" && entry.uuid !== "") return entry.uuid;
  return createHash("sha256")
    .update(`claude:compact:${entryIndex}:${entry?.timestamp ?? ""}:${entry?.compactMetadata?.trigger ?? ""}`)
    .digest("hex")
    .slice(0, 24);
}

/** Convert a scanned compaction record to an EverOS `role: "compaction"` message. */
export function compactionMessage(compaction, { empty = false } = {}) {
  return {
    message_id: `compaction:${compaction.id}`.slice(0, MESSAGE_ID_MAX_LEN),
    sender_id: "host",
    role: "compaction",
    timestamp: compaction.timestamp,
    content: empty ? "" : truncateMiddle(compaction.summary ?? "", TOOL_RESULT_MAX_CHARS),
  };
}

/**
 * Walk a parsed Claude Code transcript into a unified physical event sequence
 * of turn segments and compaction boundaries. Mid-turn compactions split a turn
 * into `[pre-compaction segment, compaction, post-compaction segment]` under
 * the same `turnId`, so `Stop`, `/sync`, and `before` agree 100%.
 */
export function scanTranscript(entries, { baseIndex = 0, initialTurnId = null } = {}) {
  const clean = (entries ?? []).filter((e) => e?.isSidechain !== true);
  const compactions = [];
  const events = [];
  const turnOrder = [];
  const turnStart = new Map();
  const turnEnd = new Map();
  const messageIndex = new Map();
  let previousTs = firstMillis(clean);
  let activeTurnId = initialTurnId;
  let currentSeg = null;
  let pendingCompaction = null;
  let lastTurn = initialTurnId;

  for (let i = 0; i < clean.length; i += 1) {
    const entry = clean[i];
    const idx = baseIndex + i;
    const ts = millis(entry, previousTs);
    previousTs = ts;

    if (entry?.type === "system" && entry?.subtype === "compact_boundary") {
      // Split the current segment at the compaction boundary, but remember
      // `activeTurnId` so an assistant reply landing right after a mid-turn
      // compaction stays associated with the same turn.
      currentSeg = null;
      const compaction = {
        id: compactionId(entry, idx),
        entryIndex: idx,
        timestamp: ts,
        summary: "",
        afterTurnId: lastTurn,
      };
      compactions.push(compaction);
      events.push({ kind: "compaction", compaction });
      pendingCompaction = compaction;
      continue;
    }

    if (entry?.type === "user" && entry?.isCompactSummary === true) {
      if (pendingCompaction && !pendingCompaction.summary) {
        pendingCompaction.summary = textOf(blocksOf(entry));
      }
      pendingCompaction = null;
      continue;
    }

    if ((entry?.type === "user" || entry?.type === "assistant") && typeof entry?.uuid === "string" && entry.uuid) {
      const mid = `${entry.type}:${entry.uuid}`.slice(0, MESSAGE_ID_MAX_LEN);
      messageIndex.set(mid, idx);
    }

    const pid = typeof entry?.promptId === "string" && entry.promptId !== "" ? entry.promptId : null;
    if (pid !== null) {
      pendingCompaction = null;
      activeTurnId = pid;
      if (!turnStart.has(pid)) {
        turnStart.set(pid, idx);
        turnOrder.push(pid);
      }
      turnEnd.set(pid, idx);
      lastTurn = pid;
      if (!currentSeg || currentSeg.turnId !== pid) {
        currentSeg = { kind: "segment", turnId: pid, entries: [entry], entryIndices: [idx], startIndex: idx, endIndex: idx };
        events.push(currentSeg);
      } else {
        currentSeg.entries.push(entry);
        currentSeg.entryIndices.push(idx);
        currentSeg.endIndex = idx;
      }
      continue;
    }

    if (entry?.type === "user" || entry?.type === "assistant") {
      pendingCompaction = null;
      if (!currentSeg) {
        currentSeg = { kind: "segment", turnId: activeTurnId, entries: [entry], entryIndices: [idx], startIndex: idx, endIndex: idx };
        events.push(currentSeg);
      } else {
        currentSeg.entries.push(entry);
        currentSeg.entryIndices.push(idx);
        currentSeg.endIndex = idx;
      }
      if (activeTurnId) turnEnd.set(activeTurnId, idx);
    } else if (currentSeg) {
      currentSeg.entries.push(entry);
      currentSeg.entryIndices.push(idx);
      currentSeg.endIndex = idx;
      if (currentSeg.turnId) turnEnd.set(currentSeg.turnId, idx);
    }
  }

  const lastEntryIndex = clean.length > 0 ? baseIndex + clean.length - 1 : baseIndex - 1;
  return { compactions, events, turnOrder, turnStart, turnEnd, messageIndex, lastEntryIndex };
}

const CURSOR_TAIL_TURNS = 16;

function lineDigest(lineStr) {
  return createHash("sha256").update(lineStr).digest("hex").slice(0, 16);
}

function firstNonEmptyLine(buf) {
  let lineStart = 0;
  for (let i = 0; i <= buf.length; i += 1) {
    if (i < buf.length && buf[i] !== 0x0a) continue;
    const s = buf.subarray(lineStart, i).toString("utf8").trim();
    if (s) return s;
    lineStart = i + 1;
  }
  return null;
}

export function fileIdentity(ino, firstLine) {
  if (!Number.isFinite(ino)) return null;
  return `${ino}:${firstLine ? lineDigest(firstLine) : "empty"}`;
}

/**
 * Scan transcript from byte offset when a valid cursor (`path`, `ino`, `fileId`,
 * `offset`, `anchorHash`) points at a verified boundary; otherwise perform a
 * full scan and return a fresh cursor and unified `fileId`.
 */
export async function scanCompactionsIncremental(filePath, cursor = null) {
  const empty = { compactions: [], events: [], turnOrder: [], turnStart: new Map(), turnEnd: new Map(), messageIndex: new Map(), lastEntryIndex: -1, fileId: null, ino: null };
  if (!filePath) return { scan: empty, nextCursor: null };
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return { scan: empty, nextCursor: null };
  }

  const canResume = cursor
    && cursor.path === filePath
    && cursor.ino === stat.ino
    && Number.isInteger(cursor.offset)
    && cursor.offset > 0
    && cursor.offset <= stat.size;

  if (canResume) {
    try {
      const fh = await fs.open(filePath, "r");
      try {
        const headLen = Math.min(4096, stat.size);
        const headBuf = Buffer.alloc(headLen);
        if (headLen > 0) await fh.read(headBuf, 0, headLen, 0);
        const headLine = firstNonEmptyLine(headBuf);
        const currentFileId = fileIdentity(stat.ino, headLine);
        const fileIdOk = !cursor.fileId || currentFileId === cursor.fileId;

        const len = stat.size - cursor.offset;
        const buf = Buffer.alloc(len);
        if (len > 0) await fh.read(buf, 0, len, cursor.offset);
        const firstLine = firstNonEmptyLine(buf);
        const hashOk = !cursor.anchorHash || (firstLine !== null && lineDigest(firstLine) === cursor.anchorHash);
        if (fileIdOk && hashOk) {
          const scan = scanTranscript(parseTranscript(buf.toString("utf8")), {
            baseIndex: cursor.baseIndex,
            initialTurnId: cursor.activeTurnId ?? null,
          });
          scan.fileId = currentFileId;
          scan.ino = stat.ino;
          const nextCursor = computeTailCursor(
            filePath,
            stat.ino,
            currentFileId,
            buf,
            cursor.offset,
            cursor.baseIndex,
            cursor.activeTurnId ?? null,
          ) ?? { ...cursor, ...(currentFileId ? { fileId: currentFileId } : {}) };
          return { scan, nextCursor };
        }
      } finally {
        await fh.close();
      }
    } catch {
      // Fall through to full read on any incremental I/O hiccup.
    }
  }

  let buf;
  try {
    buf = await fs.readFile(filePath);
  } catch {
    return { scan: empty, nextCursor: null };
  }
  const currentFileId = fileIdentity(stat.ino, firstNonEmptyLine(buf));
  const scan = scanTranscript(parseTranscript(buf.toString("utf8")), { baseIndex: 0 });
  scan.fileId = currentFileId;
  scan.ino = stat.ino;
  const nextCursor = computeTailCursor(filePath, stat.ino, currentFileId, buf, 0, 0, null);
  return { scan, nextCursor };
}

function computeTailCursor(filePath, ino, fileId, buf, baseOffset, baseIndex, initialTurnId) {
  let cleanIdx = baseIndex;
  let activeTurnId = initialTurnId;
  let lastCompactAnchor = null;
  let postCompactTurnStarts = [];
  const seenTurnInWindow = new Set();
  let lineStart = 0;

  for (let i = 0; i <= buf.length; i += 1) {
    if (i < buf.length && buf[i] !== 0x0a) continue;
    const lineStr = buf.subarray(lineStart, i).toString("utf8").trim();
    if (lineStr) {
      try {
        const entry = JSON.parse(lineStr);
        if (entry?.isSidechain !== true) {
          const byteOffset = baseOffset + lineStart;
          if (entry?.type === "system" && entry?.subtype === "compact_boundary") {
            lastCompactAnchor = {
              path: filePath,
              ino,
              ...(fileId ? { fileId } : {}),
              offset: byteOffset,
              baseIndex: cleanIdx,
              anchorHash: lineDigest(lineStr),
              ...(activeTurnId ? { activeTurnId } : {}),
            };
            postCompactTurnStarts = [];
            seenTurnInWindow.clear();
          } else if (typeof entry?.promptId === "string" && entry.promptId !== "") {
            if (!seenTurnInWindow.has(entry.promptId)) {
              seenTurnInWindow.add(entry.promptId);
              postCompactTurnStarts.push({
                path: filePath,
                ino,
                ...(fileId ? { fileId } : {}),
                offset: byteOffset,
                baseIndex: cleanIdx,
                anchorHash: lineDigest(lineStr),
                ...(activeTurnId ? { activeTurnId } : {}),
              });
            }
            activeTurnId = entry.promptId;
          }
          cleanIdx += 1;
        }
      } catch { /* ignore partial line */ }
    }
    lineStart = i + 1;
  }

  let anchor = null;
  if (postCompactTurnStarts.length > CURSOR_TAIL_TURNS) {
    anchor = postCompactTurnStarts[postCompactTurnStarts.length - CURSOR_TAIL_TURNS];
  } else if (lastCompactAnchor) {
    anchor = lastCompactAnchor;
  }
  return anchor && anchor.offset > 0 ? anchor : null;
}

export async function scanCompactions(filePath) {
  const { scan } = await scanCompactionsIncremental(filePath, null);
  return scan;
}

/** Snapshot the current transcript end index + file identity for privacy floors (`/on`, `/sync`). Returns `null` when the file does not exist yet so restored historical files are never trusted without per-turn auth. */
export async function transcriptFloor(filePath) {
  if (!filePath) return null;
  try {
    await fs.stat(filePath);
  } catch {
    return null;
  }
  const scan = await scanCompactions(filePath);
  if (!scan.fileId) return null;
  return { path: filePath, ino: scan.ino, fileId: scan.fileId, entryIndex: scan.lastEntryIndex };
}

function toEverosMessagesIndexed(
  entries,
  entryIndices,
  { userId, agentId, knownToolCalls, filterCleanup = true, onCleanupCall, onUserStart } = {},
) {
  const rows = [];
  let previousTs = firstMillis(entries);
  let openAssistant = null;

  const closeAssistant = () => { openAssistant = null; };

  for (let k = 0; k < entries.length; k += 1) {
    const entry = entries[k];
    const entryIndex = entryIndices ? entryIndices[k] : k;
    const ts = millis(entry, previousTs);
    previousTs = ts;

    if (entry?.type === "assistant") {
      const blocks = blocksOf(entry);
      const text = textOf(blocks);
      const calls = blocks
        .filter((b) => b?.type === "tool_use" && b.id && b.name)
        .map((b) => ({
          id: b.id,
          type: "function",
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        }));
      if (!text && calls.length === 0) continue;

      const sameTurn = openAssistant && entry.requestId && openAssistant.requestId === entry.requestId;
      if (sameTurn) {
        if (text) {
          openAssistant.row.message.content = [openAssistant.row.message.content, text].filter(Boolean).join("\n\n");
        }
        if (calls.length) {
          openAssistant.row.message.tool_calls = [...(openAssistant.row.message.tool_calls ?? []), ...calls];
        }
        openAssistant.row.entryIndex = entryIndex;
        continue;
      }
      const message = { ...messageId("assistant", entry.uuid), sender_id: agentId, role: "assistant", timestamp: ts, content: text };
      if (calls.length) message.tool_calls = calls;
      const row = { message, entryIndex };
      rows.push(row);
      openAssistant = entry.requestId ? { requestId: entry.requestId, row } : null;
      continue;
    }

    if (entry?.type === "user") {
      if (entry.isCompactSummary === true) continue;
      const blocks = blocksOf(entry);
      const results = blocks.filter((b) => b?.type === "tool_result" && b.tool_use_id);
      if (results.length) {
        closeAssistant();
        for (const block of results) {
          rows.push({
            message: {
              ...messageId("tool", block.tool_use_id),
              sender_id: agentId,
              role: "tool",
              timestamp: ts,
              content: toolResultText(block),
              tool_call_id: block.tool_use_id,
            },
            entryIndex,
          });
        }
        continue;
      }
      if (!entry.promptSource) continue;
      const text = stripInjectedMemory(stripHostWrappers(textOf(blocks))).trim();
      if (!text || parseCommand(text)) continue;
      closeAssistant();
      rows.push({
        message: { ...messageId("user", entry.uuid), sender_id: userId, role: "user", timestamp: ts, content: text },
        entryIndex,
      });
      continue;
    }
  }

  // Drop a tool result whose call is not in this turn: it is an answer with no
  // question, and an agent strategy would get a result whose request it never
  // saw. The engine itself only refuses role="tool" with NO tool_call_id (422),
  // which the filter above already makes unrepresentable. Across 3407 real 1.x
  // turns this dropped 26 of 26081 tool rows.
  const redact = redactInviteCodes;
  const known = knownToolCalls ?? new Set();
  const kept = [];
  let bucket = [];
  let bucketDirty = false;
  let anonTurnStart = null;
  const flushBucket = () => {
    if (bucket.length && !bucketDirty) kept.push(...bucket);
    bucket = [];
    bucketDirty = false;
  };
  for (const row of rows) {
    const message = row.message;
    if (message.role === "user") {
      if (filterCleanup) flushBucket();
      anonTurnStart = row.entryIndex;
      onUserStart?.(row.entryIndex);
    }
    // Drop the whole setup turn, including assistant replies, tool output
    // and any later compaction that might summarize the private exchange.
    if (hasMemoryCleanupCall(message) || isSetupMessage(message) ||
        (message.role === "user" && setupRequest(message.content, true))) {
      onCleanupCall?.(anonTurnStart, row.entryIndex);
      bucketDirty = true;
      continue;
    }
    if (message.role === "assistant") for (const call of message.tool_calls ?? []) known.add(call.id);
    if (message.role === "tool" && !known.has(message.tool_call_id)) continue;
    const outRow = {
      ...row,
      anonTurnStart,
      message: {
        ...message,
        content: redact(message.content),
        ...(message.tool_calls
          ? {
              tool_calls: message.tool_calls.map((c) => ({
                ...c,
                function: { ...c.function, arguments: redact(c.function?.arguments) },
              })),
            }
          : {}),
      },
    };
    if (filterCleanup) bucket.push(outRow);
    else kept.push(outRow);
  }
  if (filterCleanup) flushBucket();
  return kept;
}

export function toEverosMessages(entries, options = {}) {
  return toEverosMessagesIndexed(entries, null, options).map((r) => r.message);
}

function shouldIncludeCompaction(compaction, policy) {
  if (policy === "none") return false;
  if (policy === "all" || policy === undefined) return true;
  if (policy instanceof Set) return policy.has(compaction.id);
  if (typeof policy === "function") return Boolean(policy(compaction));
  return false;
}

/**
 * Convert a scanned transcript into tagged `{ message, entryIndex, turnId, compactionId }`
 * items in exact physical event order, preserving each message's individual JSONL entryIndex.
 */
export function scanToTaggedMessages(
  scan,
  { userId, agentId, includeCompactions = "all", emptyCompactionSummary = false } = {},
) {
  const staged = [];
  const knownByTurn = new Map();
  const turnFirstIndex = new Map();
  const cleanupTurns = new Set();
  let firstCleanupStart = Infinity;
  let anonTurnId = null;
  let anonSeq = 0;

  for (const event of scan?.events ?? []) {
    if (event.kind === "compaction") {
      staged.push({ kind: "compaction", compaction: event.compaction });
      continue;
    }
    if (Number.isInteger(event.privateTurnStart)) {
      firstCleanupStart = Math.min(firstCleanupStart, event.privateTurnStart);
    }
    if (event.turnId) anonTurnId = null;
    const tid = event.turnId ?? "__none__";
    if (!knownByTurn.has(tid)) knownByTurn.set(tid, new Set());
    const rawCleanupCalls = [];
    let lastUserStart = null;
    const rawRows = toEverosMessagesIndexed(event.entries, event.entryIndices, {
      userId,
      agentId,
      knownToolCalls: knownByTurn.get(tid),
      filterCleanup: false,
      onCleanupCall: (turnStartIdx, callIdx) => rawCleanupCalls.push({ turnStartIdx, callIdx }),
      onUserStart: (idx) => { lastUserStart = idx; },
    });
    if (event.turnId && !turnFirstIndex.has(event.turnId)) {
      turnFirstIndex.set(event.turnId, scan?.turnStart?.get(event.turnId) ?? event.startIndex);
    }
    const resolveAnonId = (turnStartIdx) => {
      if (turnStartIdx !== null && turnStartIdx !== undefined) {
        anonTurnId = `\0anon:s:${turnStartIdx}`;
        return anonTurnId;
      }
      if (!anonTurnId) {
        anonSeq += 1;
        anonTurnId = `\0anon:${anonSeq}`;
      }
      return anonTurnId;
    };
    for (const { turnStartIdx, callIdx } of rawCleanupCalls) {
      const targetTid = event.turnId
        ?? (turnStartIdx !== null && turnStartIdx !== undefined ? `\0anon:s:${turnStartIdx}` : resolveAnonId(null));
      const start = turnStartIdx ?? callIdx;
      const prevFirst = turnFirstIndex.get(targetTid);
      if (prevFirst === undefined || start < prevFirst) {
        turnFirstIndex.set(targetTid, start);
      }
      cleanupTurns.add(targetTid);
    }
    for (const row of rawRows) {
      const logicalTurnId = event.turnId ?? resolveAnonId(row.anonTurnStart);
      const prevFirst = turnFirstIndex.get(logicalTurnId);
      const rowStart = row.anonTurnStart ?? row.entryIndex;
      if (prevFirst === undefined || rowStart < prevFirst) {
        turnFirstIndex.set(logicalTurnId, rowStart);
      }
      if (hasMemoryCleanupCall(row.message)) cleanupTurns.add(logicalTurnId);
      staged.push({
        kind: "message",
        message: row.message,
        entryIndex: row.entryIndex,
        turnId: event.turnId,
        logicalTurnId,
      });
    }
    if (!event.turnId && lastUserStart !== null) {
      anonTurnId = `\0anon:s:${lastUserStart}`;
    }
  }

  for (const tid of cleanupTurns) {
    firstCleanupStart = Math.min(firstCleanupStart, turnFirstIndex.get(tid) ?? Infinity);
  }

  const out = [];
  for (const item of staged) {
    if (item.kind === "compaction") {
      if (shouldIncludeCompaction(item.compaction, includeCompactions)) {
        out.push({
          message: compactionMessage(item.compaction, {
            empty: emptyCompactionSummary || item.compaction.entryIndex >= firstCleanupStart,
          }),
          entryIndex: item.compaction.entryIndex,
          turnId: null,
          compactionId: item.compaction.id,
        });
      }
      continue;
    }
    if (!cleanupTurns.has(item.logicalTurnId)) {
      out.push({
        message: item.message,
        entryIndex: item.entryIndex,
        turnId: item.turnId,
        compactionId: null,
      });
    }
  }
  return out;
}

/**
 * Convert one turn (`turnId`) plus any eligible compactions before or inside it
 * into tagged items in exact physical event order for `Stop` capture.
 */
export function turnToTaggedMessages(
  scan,
  turnId,
  { userId, agentId, allowedCompactions = new Set(), emptyCompactionSummary = false } = {},
) {
  const staged = [];
  const turnEnd = scan?.turnEnd?.get(turnId);
  const upper = turnEnd === undefined ? Infinity : turnEnd;
  const knownToolCalls = new Set();
  const priorKnownByTurn = new Map();
  const checkCleanupBefore = Boolean(allowedCompactions?.size && !emptyCompactionSummary);
  const turnFirstIndex = new Map();
  const cleanupTurns = new Set();
  let firstCleanupStart = Infinity;
  let anonTurnId = null;
  let anonSeq = 0;
  let isCleanup = false;

  for (const event of scan?.events ?? []) {
    if (event.kind === "compaction") {
      if (event.compaction.entryIndex <= upper && allowedCompactions.has(event.compaction.id)) {
        staged.push({ kind: "compaction", compaction: event.compaction });
      }
      continue;
    }
    if (event.turnId) anonTurnId = null;
    if (event.turnId !== turnId) {
      if (checkCleanupBefore && event.startIndex <= upper) {
        if (Number.isInteger(event.privateTurnStart)) {
          firstCleanupStart = Math.min(firstCleanupStart, event.privateTurnStart);
        }
        const tid = event.turnId ?? "__none__";
        if (!priorKnownByTurn.has(tid)) priorKnownByTurn.set(tid, new Set());
        const rawCleanupCalls = [];
        let lastUserStart = null;
        const prior = toEverosMessagesIndexed(event.entries, event.entryIndices, {
          userId,
          agentId,
          knownToolCalls: priorKnownByTurn.get(tid),
          filterCleanup: false,
          onCleanupCall: (turnStartIdx, callIdx) => rawCleanupCalls.push({ turnStartIdx, callIdx }),
          onUserStart: (idx) => { lastUserStart = idx; },
        });
        if (event.turnId && !turnFirstIndex.has(event.turnId)) {
          turnFirstIndex.set(event.turnId, scan?.turnStart?.get(event.turnId) ?? event.startIndex);
        }
        const resolveAnonId = (turnStartIdx) => {
          if (turnStartIdx !== null && turnStartIdx !== undefined) {
            anonTurnId = `\0anon:s:${turnStartIdx}`;
            return anonTurnId;
          }
          if (!anonTurnId) {
            anonSeq += 1;
            anonTurnId = `\0anon:${anonSeq}`;
          }
          return anonTurnId;
        };
        for (const { turnStartIdx, callIdx } of rawCleanupCalls) {
          const targetTid = event.turnId
            ?? (turnStartIdx !== null && turnStartIdx !== undefined ? `\0anon:s:${turnStartIdx}` : resolveAnonId(null));
          const start = turnStartIdx ?? callIdx;
          const prevFirst = turnFirstIndex.get(targetTid);
          if (prevFirst === undefined || start < prevFirst) {
            turnFirstIndex.set(targetTid, start);
          }
          cleanupTurns.add(targetTid);
        }
        for (const row of prior) {
          const logicalTurnId = event.turnId ?? resolveAnonId(row.anonTurnStart);
          const prevFirst = turnFirstIndex.get(logicalTurnId);
          const rowStart = row.anonTurnStart ?? row.entryIndex;
          if (prevFirst === undefined || rowStart < prevFirst) {
            turnFirstIndex.set(logicalTurnId, rowStart);
          }
          if (hasMemoryCleanupCall(row.message)) cleanupTurns.add(logicalTurnId);
        }
        if (!event.turnId && lastUserStart !== null) {
          anonTurnId = `\0anon:s:${lastUserStart}`;
        }
      }
      continue;
    }
    if (Number.isInteger(event.privateTurnStart)) {
      isCleanup = true;
      cleanupTurns.add(turnId);
    }
    let rawTargetCleanup = false;
    const rows = toEverosMessagesIndexed(event.entries, event.entryIndices, {
      userId,
      agentId,
      knownToolCalls,
      filterCleanup: false,
      onCleanupCall: () => { rawTargetCleanup = true; },
    });
    if (!turnFirstIndex.has(turnId)) {
      turnFirstIndex.set(turnId, scan?.turnStart?.get(turnId) ?? event.startIndex);
    }
    if (rawTargetCleanup || rows.some((r) => hasMemoryCleanupCall(r.message))) {
      isCleanup = true;
      cleanupTurns.add(turnId);
    }
    for (const row of rows) {
      staged.push({ kind: "message", message: row.message, entryIndex: row.entryIndex });
    }
  }
  if (isCleanup) return [];

  for (const tid of cleanupTurns) {
    firstCleanupStart = Math.min(firstCleanupStart, turnFirstIndex.get(tid) ?? Infinity);
  }

  return staged.map((item) => {
    if (item.kind === "compaction") {
      return {
        message: compactionMessage(item.compaction, {
          empty: emptyCompactionSummary || item.compaction.entryIndex >= firstCleanupStart,
        }),
        entryIndex: item.compaction.entryIndex,
        turnId: null,
        compactionId: item.compaction.id,
      };
    }
    return { message: item.message, entryIndex: item.entryIndex, turnId, compactionId: null };
  });
}

function looksComplete(turn) {
  const conversational = turn.filter((e) => (e?.type === "user" && e?.isCompactSummary !== true) || e?.type === "assistant");
  return conversational.length > 0 && conversational.at(-1).type === "assistant";
}

export function lastPromptId(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const id = entries[i]?.promptId;
    if (typeof id === "string" && id !== "" && entries[i]?.isSidechain !== true) return id;
  }
  return null;
}

export async function readAllMessages(
  filePath,
  { userId, agentId, includeCompactions = "all", emptyCompactionSummary = false } = {},
) {
  if (!filePath) return [];
  const scan = await scanCompactions(filePath);
  return scanToTaggedMessages(scan, { userId, agentId, includeCompactions, emptyCompactionSummary })
    .map((x) => x.message);
}

/**
 * Read recent `(user | agent, text)` pairs strictly after the latest compaction
 * AND strictly limited to the session's `allowedTurns` whitelist. Uses segment
 * `startIndex` so a post-compaction reply from a mid-turn compaction is kept.
 */
export async function readConversationBefore(
  filePath,
  { allowedTurns, allowedTurnsPath, maxPairs = 12, scan: preScanned } = {},
) {
  if (!filePath || !Array.isArray(allowedTurns) || allowedTurns.length === 0) return [];
  if (allowedTurnsPath && allowedTurnsPath !== filePath) return [];
  const scan = preScanned ?? await scanCompactions(filePath);
  const allowed = new Set(allowedTurns);
  const lastCompactionIdx = scan.compactions.length > 0 ? scan.compactions.at(-1).entryIndex : -1;
  const pairs = [];
  for (const event of scan.events) {
    if (event.kind !== "segment" || !event.turnId || !allowed.has(event.turnId)) continue;
    if (event.startIndex <= lastCompactionIdx) continue;
    const msgs = toEverosMessages(event.entries, { userId: "user", agentId: "agent" });
    for (const m of msgs) {
      if (m.role === "user" && m.content) pairs.push(["user", m.content]);
      else if (m.role === "assistant" && m.content) pairs.push(["agent", m.content]);
    }
  }
  return pairs.slice(-maxPairs * 2);
}

export async function readTurn(filePath, promptId, options = {}) {
  const attempts = options.attempts ?? TRANSCRIPT_READ_ATTEMPTS;
  const delayMs = options.delayMs ?? TRANSCRIPT_READ_DELAY_MS;
  let latest = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let text;
    try {
      text = await fs.readFile(filePath, "utf8");
    } catch {
      text = "";
    }
    const turn = sliceTurn(parseTranscript(text), promptId);
    if (turn.length > latest.length) latest = turn;
    if (looksComplete(turn)) return turn;
    if (attempt < attempts - 1) await sleep(delayMs);
  }
  return latest;
}
