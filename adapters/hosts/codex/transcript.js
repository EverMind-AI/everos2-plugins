import { hasMemoryCleanupCall, isSetupMessage, redactInviteCodes } from "#everos/credentials";
import fs from "node:fs/promises";
import os from "node:os";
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
import { parseHistoryCommand as parseCommand, setupRequest } from "../../../core/tools/command-input.js";

/**
 * Codex rollout reader: top-level `response_item` carries conversation and
 * top-level `compacted` marks a context compaction. `event_msg` and
 * `compacted.payload.replacement_history` are ignored as UI echoes / snapshots.
 */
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

export function turnIdOf(entry) {
  const payload = entry?.payload;
  const stamped = payload?.internal_chat_message_metadata_passthrough?.turn_id;
  if (typeof stamped === "string" && stamped !== "") return stamped;
  const own = payload?.turn_id;
  return typeof own === "string" && own !== "" ? own : null;
}

function isTurnBoundaryEntry(entry) {
  return entry?.type === "turn_context"
    || (entry?.type === "event_msg" && entry?.payload?.type === "task_started");
}

export function isEphemeralHookInput(input) {
  if (!input || typeof input !== "object") return false;
  // Codex serializes Option<PathBuf> as `"transcript_path": null` for ephemeral
  // threads (app-generated background helpers and `codex exec --ephemeral`),
  // which can never be captured on Stop and would otherwise leave empty sessions.
  // An omitted key (`undefined`) is left alone for synthetic callers without one.
  return Object.prototype.hasOwnProperty.call(input, "transcript_path")
    && (input.transcript_path === null
      || (typeof input.transcript_path === "string" && input.transcript_path.trim() === ""));
}

function isSubagentSessionMeta(payload) {
  if (!payload || typeof payload !== "object") return false;
  const src = payload.source;
  const threadSrc = payload.thread_source;
  return Boolean(src?.subagent)
    || src === "subagent"
    || threadSrc === "subagent"
    || Boolean(src?.internal)
    || src === "internal"
    || src === "guardian_review"
    || src === "memory_consolidation"
    || threadSrc === "guardian_review"
    || threadSrc === "memory_consolidation";
}

function parentSessionFromMeta(payload) {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload.source?.subagent?.thread_spawn?.parent_thread_id
    ?? payload.source?.subagent?.parent_thread_id
    ?? payload.parent_thread_id
    ?? payload.parent_session_id;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed && trimmed !== "unknown" && trimmed !== "default" ? trimmed : null;
}

export function isSubagentRollout(entries) {
  for (const entry of entries ?? []) {
    if (entry?.type === "session_meta") return isSubagentSessionMeta(entry.payload);
  }
  return false;
}

async function readFirstNonEmptyLine(filePath, maxBytes = 4 * 1024 * 1024) {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
    const chunk = Buffer.allocUnsafe(16384);
    const pieces = [];
    let total = 0;
    let reachedEof = false;
    while (total < maxBytes) {
      const toRead = Math.min(chunk.length, maxBytes - total);
      const { bytesRead } = await handle.read(chunk, 0, toRead, total);
      if (bytesRead <= 0) {
        reachedEof = true;
        break;
      }
      const slice = Buffer.from(chunk.subarray(0, bytesRead));
      total += bytesRead;
      let start = 0;
      while (start < slice.length) {
        const nl = slice.indexOf(0x0a, start);
        if (nl < 0) {
          pieces.push(slice.subarray(start));
          break;
        }
        pieces.push(slice.subarray(start, nl));
        const candidate = Buffer.concat(pieces).toString("utf8").replace(/^\uFEFF/, "").trim();
        if (candidate) return { line: candidate, missing: false, error: false, truncated: false };
        pieces.length = 0;
        start = nl + 1;
      }
    }
    if (!reachedEof && total >= maxBytes) {
      const probe = Buffer.allocUnsafe(1);
      const { bytesRead } = await handle.read(probe, 0, 1, total);
      if (bytesRead > 0) {
        return { line: null, missing: false, error: true, truncated: true };
      }
    }
    if (!pieces.length) return { line: "", missing: false, error: false, truncated: false };
    return {
      line: Buffer.concat(pieces).toString("utf8").replace(/^\uFEFF/, "").trim(),
      missing: false,
      error: false,
      truncated: false,
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { line: null, missing: true, error: false, truncated: false };
    }
    return { line: null, missing: false, error: true, truncated: false };
  } finally {
    await handle?.close().catch(() => {});
  }
}

const MAX_ANCESTOR_DEPTH = 8;
const MAX_ROLLOUT_SCAN_DIRS = 64;
const MAX_SAME_DIR_SCAN_FILES = 32;
const ROLLOUT_SCAN_BUDGET_MS = 500;

function matchesRolloutThread(fileName, threadId) {
  return fileName.endsWith(".jsonl")
    && (fileName === `${threadId}.jsonl` || fileName.endsWith(`-${threadId}.jsonl`));
}

async function readDirCached(dir, cache) {
  if (cache?.dirEntries?.has(dir)) return cache.dirEntries.get(dir);
  let result;
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    result = { entries, error: false };
  } catch (error) {
    result = { entries: null, error: error?.code !== "ENOENT" };
  }
  cache?.dirEntries?.set(dir, result);
  return result;
}

async function scanDirForThreadRollout(dir, threadId, cache) {
  const { entries, error } = await readDirCached(dir, cache);
  if (!entries) return { hit: null, subdirs: [], error };
  const subdirs = [];
  for (const entry of entries) {
    if (entry.isFile() && matchesRolloutThread(entry.name, threadId)) {
      return { hit: path.join(dir, entry.name), subdirs: [], error: false };
    }
    if (entry.isDirectory()) {
      subdirs.push(entry.name);
    }
  }
  subdirs.sort((a, b) => b.localeCompare(a));
  return { hit: null, subdirs: subdirs.map((name) => path.join(dir, name)), error: false };
}

async function scanSameDirByMetaId(dir, threadId, excludeFile, cache) {
  const { entries, error } = await readDirCached(dir, cache);
  if (!entries) return { file: null, timedOut: false, truncated: error };
  const names = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const candidate = path.join(dir, entry.name);
    if (candidate === excludeFile) continue;
    names.push(entry.name);
  }
  // Sort by filename descending (Codex rollout names carry ISO timestamps)
  // BEFORE opening files so huge session directories never stat thousands of files.
  names.sort((a, b) => b.localeCompare(a));
  const limited = names.slice(0, MAX_SAME_DIR_SCAN_FILES);
  let sawUnreadable = false;
  for (const name of limited) {
    if (cache?.deadlineAt && Date.now() > cache.deadlineAt) {
      return { file: null, timedOut: true, truncated: true };
    }
    const candidate = path.join(dir, name);
    const first = await readFirstNonEmptyLine(candidate);
    if (first.error || first.truncated) {
      sawUnreadable = true;
      continue;
    }
    if (!first.line) continue;
    try {
      const entry = JSON.parse(first.line);
      if (entry?.type === "session_meta" && entry?.payload?.id === threadId) {
        return { file: candidate, timedOut: false, truncated: false };
      }
    } catch {
      sawUnreadable = true;
    }
  }
  return {
    file: null,
    timedOut: false,
    truncated: Boolean(sawUnreadable || names.length > MAX_SAME_DIR_SCAN_FILES),
  };
}

async function findCodexRolloutForThread(childFilePath, threadId, cache) {
  if (!threadId || typeof threadId !== "string") return { file: null, timedOut: false, truncated: false };
  const roots = [];
  const seenRoots = new Set();
  const addRoot = (dir) => {
    if (!dir || seenRoots.has(dir)) return;
    seenRoots.add(dir);
    roots.push(dir);
  };
  let startDir = null;
  if (typeof childFilePath === "string" && childFilePath.trim()) {
    startDir = path.dirname(childFilePath);
    addRoot(startDir);
    let cur = startDir;
    for (let depth = 0; depth < 3; depth += 1) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      if (path.basename(parent) === "sessions") {
        addRoot(parent);
        break;
      }
      cur = parent;
    }
  }
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
  addRoot(path.join(codexHome, "sessions"));

  const visitedDirs = new Set();
  const queue = [...roots];
  let scanned = 0;
  let sawReadError = false;
  while (queue.length && scanned < MAX_ROLLOUT_SCAN_DIRS) {
    if (cache?.deadlineAt && Date.now() > cache.deadlineAt) {
      return { file: null, timedOut: true, truncated: true };
    }
    const dir = queue.shift();
    if (!dir || visitedDirs.has(dir)) continue;
    visitedDirs.add(dir);
    scanned += 1;
    const { hit, subdirs, error } = await scanDirForThreadRollout(dir, threadId, cache);
    if (error) sawReadError = true;
    if (hit) return { file: hit, timedOut: false, truncated: false };
    for (const sub of subdirs) {
      if (!visitedDirs.has(sub) && queue.length + scanned < MAX_ROLLOUT_SCAN_DIRS * 2) {
        queue.push(sub);
      }
    }
  }
  const hitDirCap = queue.length > 0 && scanned >= MAX_ROLLOUT_SCAN_DIRS;
  if (startDir) {
    const metaHit = await scanSameDirByMetaId(startDir, threadId, childFilePath, cache);
    if (metaHit.file) return metaHit;
    return {
      file: null,
      timedOut: metaHit.timedOut,
      truncated: Boolean(metaHit.truncated || hitDirCap || sawReadError),
    };
  }
  return { file: null, timedOut: false, truncated: Boolean(hitDirCap || sawReadError) };
}

export async function inspectCodexTranscript(filePath) {
  if (!filePath || typeof filePath !== "string") return { isSubagent: false, parentSessionId: null, readError: false };
  try {
    const first = await readFirstNonEmptyLine(filePath);
    if (first.missing) return { isSubagent: false, parentSessionId: null, readError: false };
    if (first.error || first.truncated) return { isSubagent: false, parentSessionId: null, readError: true };
    if (!first.line) return { isSubagent: false, parentSessionId: null, readError: false };
    const entry = JSON.parse(first.line);
    if (entry?.type !== "session_meta") return { isSubagent: false, parentSessionId: null, readError: false };
    return {
      isSubagent: isSubagentSessionMeta(entry.payload),
      ...(entry.payload?.source === "cli" ? {surface:"cli"} : {}),
      parentSessionId: parentSessionFromMeta(entry.payload),
      readError: false,
    };
  } catch {
    return { isSubagent: false, parentSessionId: null, readError: true };
  }
}

export async function inspectSubagentTranscript(filePath, input, directParentId = null) {
  if (isEphemeralHookInput(input)) {
    return { isSubagent: true, parentSessionId: null, parentSessions: null, unresolved: false, unresolvedParents: false };
  }
  const info = await inspectCodexTranscript(filePath);
  const directParent = typeof directParentId === "string" && directParentId.trim() ? directParentId.trim() : null;
  const firstParent = info.parentSessionId ?? directParent;
  const isSubagent = info.isSubagent || Boolean(directParent);
  if (!isSubagent) {
    return {
      isSubagent: false,
      parentSessionId: null,
      parentSessions: null,
      ...(info.surface ? {surface:info.surface} : {}),
      unresolved: Boolean(info.readError),
      unresolvedParents: false,
    };
  }
  if (!firstParent) {
    return { isSubagent: true, parentSessionId: null, parentSessions: null, unresolved: false, unresolvedParents: false };
  }
  const chain = [];
  const seen = new Set(typeof input?.session_id === "string" && input.session_id ? [input.session_id] : []);
  const cache = { dirEntries: new Map(), deadlineAt: Date.now() + ROLLOUT_SCAN_BUDGET_MS };
  let cur = firstParent;
  let curFile = filePath;
  let unresolvedParents = false;
  while (cur && chain.length < MAX_ANCESTOR_DEPTH && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    const found = await findCodexRolloutForThread(curFile, cur, cache);
    if (found.timedOut || found.truncated) {
      unresolvedParents = true;
      break;
    }
    if (!found.file) break;
    const parentInfo = await inspectCodexTranscript(found.file);
    if (parentInfo.readError) {
      unresolvedParents = true;
      break;
    }
    curFile = found.file;
    cur = parentInfo.parentSessionId;
  }
  if (cur && !seen.has(cur)) unresolvedParents = true;
  return {
    isSubagent: true,
    parentSessionId: firstParent,
    parentSessions: chain.length ? chain : null,
    unresolved: false,
    unresolvedParents,
  };
}

export async function isSubagentTranscript(filePath, input) {
  return (await inspectSubagentTranscript(filePath, input)).isSubagent;
}

export async function subagentParentSession(filePath, input) {
  return (await inspectSubagentTranscript(filePath, input)).parentSessionId;
}

export function sliceTurn(entries, turnId) {
  if (!turnId || isSubagentRollout(entries)) return [];
  let activeTurnId = null;
  const out = [];
  for (const e of entries ?? []) {
    if (isTurnBoundaryEntry(e)) {
      const ctxTurn = turnIdOf(e);
      if (ctxTurn) activeTurnId = ctxTurn;
      continue;
    }
    if (e?.type !== "response_item") continue;
    if ((turnIdOf(e) ?? activeTurnId) === turnId) out.push(e);
  }
  return out;
}

export function lastTurnId(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const id = turnIdOf(entries[i]);
    if (id) return id;
  }
  return null;
}

export function truncateMiddle(text, max, headRatio = 0.7) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const head = Math.floor(max * headRatio);
  const tail = max - head;
  const cut = s.length - max;
  return `${s.slice(0, head)}\n[... trimmed ${cut} chars by the EverOS plugin ...]\n${s.slice(s.length - tail)}`;
}

function textOfBlocks(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function millis(entry, fallback) {
  const raw = entry?.timestamp;
  const parsed = typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" ? raw : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const HOST_AUTHORED = [
  /^<[a-z_][\w-]*[\s>]/i,
  /^#\s*AGENTS\.md instructions for /i,
  /^#\s*Context from my IDE setup:/i,
];

function looksHostAuthored(text) {
  return HOST_AUTHORED.some((re) => re.test(text));
}

function isUserSpeech(text, userPrompt) {
  if (typeof userPrompt !== "string" || userPrompt.trim() === "") return !looksHostAuthored(text);
  const key = userPrompt.trim().slice(0, 200);
  return text.includes(key);
}

function messageId(role, itemId) {
  return typeof itemId === "string" && itemId !== "" ? { message_id: `${role}:${itemId}`.slice(0, MESSAGE_ID_MAX_LEN) } : {};
}

function firstMillis(entries) {
  for (const entry of entries) {
    const ts = millis(entry, NaN);
    if (Number.isFinite(ts)) return ts - 1;
  }
  return Date.now();
}

const COMPACTION_ATTACHMENT_NAME = "compaction.json";
const COMPACTION_ATTACHMENT_MIME = "application/vnd.everos.compaction+json";
const MAX_COMPACTION_PAYLOAD_BYTES = 2 * 1024 * 1024;

function compactionId(entry, entryIndex) {
  if (typeof entry?.id === "string" && entry.id !== "") return entry.id;
  if (typeof entry?.payload?.id === "string" && entry.payload.id !== "") return entry.payload.id;
  const anchor = Number.isInteger(entry?.ordinal) ? `ord:${entry.ordinal}` : `idx:${entryIndex}`;
  return createHash("sha256")
    .update(`codex:compact:${anchor}:${entry?.timestamp ?? ""}`)
    .digest("hex")
    .slice(0, 24);
}

function extractEncryptedCompaction(entry) {
  const history = entry?.payload?.replacement_history;
  if (!Array.isArray(history)) return null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i];
    if (!item || typeof item !== "object" || item.type !== "compaction") continue;
    const enc = item.encrypted_content;
    if (typeof enc !== "string" || enc.trim() === "") continue;
    const whitelisted = {
      type: "compaction",
      ...(typeof item.id === "string" && item.id !== "" ? { id: item.id } : {}),
      encrypted_content: enc,
    };
    const json = JSON.stringify(whitelisted);
    if (Buffer.byteLength(json, "utf8") > MAX_COMPACTION_PAYLOAD_BYTES) return null;
    return whitelisted;
  }
  return null;
}

/** Convert a scanned compaction record to an EverOS `role: "compaction"` message (empty summary on Codex). */
export function compactionMessage(compaction, { empty = false } = {}) {
  const msg = {
    message_id: `compaction:${compaction.id}`.slice(0, MESSAGE_ID_MAX_LEN),
    sender_id: "host",
    role: "compaction",
    timestamp: compaction.timestamp,
    content: "",
  };
  if (!empty && compaction.encrypted) {
    msg.attachments = [
      {
        name: COMPACTION_ATTACHMENT_NAME,
        content_type: COMPACTION_ATTACHMENT_MIME,
        data_base64: Buffer.from(JSON.stringify(compaction.encrypted), "utf8").toString("base64"),
      },
    ];
  }
  return msg;
}

/**
 * Walk a parsed Codex rollout into a unified physical event sequence of turn
 * segments and compaction boundaries. Mid-turn compactions split a turn into
 * `[pre-compaction segment, compaction, post-compaction segment]` under the
 * same `turnId`. Items inside `compacted.payload.replacement_history` are
 * skipped; genuine duplicate top-level user turns are preserved.
 */
export function scanTranscript(entries, { baseIndex = 0, initialTurnId = null } = {}) {
  const list = entries ?? [];
  const compactions = [];
  const events = [];
  const turnOrder = [];
  const turnStart = new Map();
  const turnEnd = new Map();
  const messageIndex = new Map();
  if (isSubagentRollout(list)) {
    return { events, compactions, turnOrder, turnStart, turnEnd, messageIndex, lastEntryIndex: -1 };
  }
  let previousTs = firstMillis(list);
  let segmentTurns = new Map(); // turnId -> { entries, startIndex, endIndex }
  let activeTurnId = initialTurnId;
  let lastTurn = initialTurnId;

  const flushSegment = () => {
    for (const [tid, seg] of segmentTurns) {
      events.push({
        kind: "segment",
        turnId: tid,
        entries: seg.entries,
        entryIndices: seg.entryIndices,
        startIndex: seg.startIndex,
        endIndex: seg.endIndex,
      });
    }
    segmentTurns = new Map();
  };

  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const idx = baseIndex + i;
    const ts = millis(entry, previousTs + 1);
    previousTs = ts;

    if (entry?.type === "compacted") {
      flushSegment();
      const encrypted = extractEncryptedCompaction(entry);
      const compaction = {
        id: compactionId(entry, idx),
        entryIndex: idx,
        timestamp: ts,
        summary: "",
        afterTurnId: lastTurn,
        ...(encrypted ? { encrypted } : {}),
      };
      compactions.push(compaction);
      events.push({ kind: "compaction", compaction });
      continue;
    }

    if (isTurnBoundaryEntry(entry)) {
      const ctxTurn = turnIdOf(entry);
      if (ctxTurn) {
        activeTurnId = ctxTurn;
        lastTurn = ctxTurn;
      }
      continue;
    }

    if (entry?.type !== "response_item") continue;
    const payload = entry.payload ?? {};
    if (typeof payload.id === "string" && payload.id) {
      const role = payload.type === "message"
        ? payload.role
        : (payload.type === "custom_tool_call" || payload.type === "function_call")
          ? "assistant"
          : (payload.type === "custom_tool_call_output" || payload.type === "function_call_output")
            ? "tool"
            : null;
      if (role) messageIndex.set(`${role}:${payload.id}`.slice(0, MESSAGE_ID_MAX_LEN), idx);
    }
    const tid = turnIdOf(entry) ?? activeTurnId;
    if (tid) {
      if (!turnStart.has(tid)) {
        turnStart.set(tid, idx);
        turnOrder.push(tid);
      }
      turnEnd.set(tid, idx);
      lastTurn = tid;
    }
    const existing = segmentTurns.get(tid);
    if (!existing) {
      segmentTurns.set(tid, { entries: [entry], entryIndices: [idx], startIndex: idx, endIndex: idx });
    } else {
      existing.entries.push(entry);
      existing.entryIndices.push(idx);
      existing.endIndex = idx;
    }
  }
  flushSegment();

  const lastEntryIndex = list.length > 0 ? baseIndex + list.length - 1 : baseIndex - 1;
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
    } catch { /* fall through */ }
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
  let activeTurnId = initialTurnId;
  let lastCompactAnchor = null;
  let postCompactTurnStarts = [];
  const seenTurnInWindow = new Set();
  let entryIdx = baseIndex;
  let lineStart = 0;

  for (let i = 0; i <= buf.length; i += 1) {
    if (i < buf.length && buf[i] !== 0x0a) continue;
    const lineStr = buf.subarray(lineStart, i).toString("utf8").trim();
    if (lineStr) {
      try {
        const entry = JSON.parse(lineStr);
        const byteOffset = baseOffset + lineStart;
        if (entry?.type === "compacted") {
          lastCompactAnchor = {
            path: filePath,
            ino,
            ...(fileId ? { fileId } : {}),
            offset: byteOffset,
            baseIndex: entryIdx,
            anchorHash: lineDigest(lineStr),
            ...(activeTurnId ? { activeTurnId } : {}),
          };
          postCompactTurnStarts = [];
          seenTurnInWindow.clear();
        } else if (isTurnBoundaryEntry(entry)) {
          const ctxTurn = turnIdOf(entry);
          if (ctxTurn) activeTurnId = ctxTurn;
        } else if (entry?.type === "response_item") {
          const tid = turnIdOf(entry) ?? activeTurnId;
          if (tid && !seenTurnInWindow.has(tid)) {
            seenTurnInWindow.add(tid);
            postCompactTurnStarts.push({
              path: filePath,
              ino,
              ...(fileId ? { fileId } : {}),
              offset: byteOffset,
              baseIndex: entryIdx,
              anchorHash: lineDigest(lineStr),
              ...(activeTurnId ? { activeTurnId } : {}),
            });
          }
        }
        entryIdx += 1;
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

/** Snapshot the current rollout end index + file identity for privacy floors (`/on`, `/sync`). Returns `null` when absent. */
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
  { userId, agentId, userPrompt, knownToolCalls, filterCleanup = true, onCleanupCall, onUserStart } = {},
) {
  if (parseCommand(userPrompt)) return [];
  const rows = [];
  const openResults = new Map();
  let previousTs = firstMillis(entries);

  for (let k = 0; k < entries.length; k += 1) {
    const entry = entries[k];
    if (entry?.type !== "response_item") continue;
    const entryIndex = entryIndices ? entryIndices[k] : k;
    const payload = entry.payload ?? {};
    const ts = millis(entry, previousTs);
    previousTs = ts;

    if (payload.type === "message") {
      if (payload.role === "user") {
        const text = stripInjectedMemory(textOfBlocks(payload.content)).trim();
        if (!text || parseCommand(text) || !isUserSpeech(text, userPrompt)) continue;
        rows.push({
          message: { ...messageId("user", payload.id), sender_id: userId, role: "user", timestamp: ts, content: text },
          entryIndex,
        });
      } else if (payload.role === "assistant") {
        // Drop intermediate Codex commentary; keep final answers and legacy no-phase entries.
        if (payload.phase === "commentary") continue;
        const text = textOfBlocks(payload.content);
        if (!text) continue;
        rows.push({
          message: { ...messageId("assistant", payload.id), sender_id: agentId, role: "assistant", timestamp: ts, content: text },
          entryIndex,
        });
      }
      continue;
    }

    if (payload.type === "custom_tool_call" || payload.type === "function_call") {
      if (!payload.call_id || !payload.name) continue;
      const args = payload.type === "function_call" ? payload.arguments : payload.input;
      rows.push({
        message: {
          ...messageId("assistant", payload.id),
          sender_id: agentId,
          role: "assistant",
          timestamp: ts,
          content: "",
          tool_calls: [
            {
              id: payload.call_id,
              type: "function",
              function: {
                name: String(payload.name),
                arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
              },
            },
          ],
        },
        entryIndex,
      });
      continue;
    }

    if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
      if (!payload.call_id) continue;
      const text = textOfBlocks(payload.output);
      const open = openResults.get(payload.call_id);
      if (open) {
        if (text) open.message.content = [open.message.content, text].filter(Boolean).join("\n");
        open.entryIndex = entryIndex;
        continue;
      }
      const row = {
        message: {
          ...messageId("tool", payload.id),
          sender_id: agentId,
          role: "tool",
          timestamp: ts,
          content: text,
          tool_call_id: payload.call_id,
        },
        entryIndex,
      };
      openResults.set(payload.call_id, row);
      rows.push(row);
      continue;
    }
  }

  for (const row of openResults.values()) {
    row.message.content = truncateMiddle(row.message.content, TOOL_RESULT_MAX_CHARS);
  }

  // A tool result whose call is not in this turn is an answer with no question.
  // EverOS rejects role="tool" without a tool_call_id outright; an orphan one it
  // accepts but everalgo then sees a result for a request it never saw.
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

/** Shared by `readAllMessages` and `/sync`, preserving each message's individual JSONL entryIndex. */
export function scanToTaggedMessages(
  scan,
  { userId, agentId, prompts, includeCompactions = "all", emptyCompactionSummary = false } = {},
) {
  const staged = [];
  const knownByTurn = new Map();
  const turnFirstIndex = new Map();
  const cleanupTurns = new Set();
  let anonTurnId = null;
  let anonSeq = 0;

  for (const event of scan?.events ?? []) {
    if (event.kind === "compaction") {
      staged.push({ kind: "compaction", compaction: event.compaction });
      continue;
    }
    if (event.turnId) anonTurnId = null;
    const tid = event.turnId ?? "__none__";
    if (!knownByTurn.has(tid)) knownByTurn.set(tid, new Set());
    const rawCleanupCalls = [];
    let lastUserStart = null;
    const rows = toEverosMessagesIndexed(event.entries, event.entryIndices, {
      userId,
      agentId,
      userPrompt: prompts?.[event.turnId],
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
    for (const row of rows) {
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

  let firstCleanupStart = Infinity;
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
  { userId, agentId, prompts, allowedCompactions = new Set(), emptyCompactionSummary = false } = {},
) {
  const staged = [];
  const turnEnd = scan?.turnEnd?.get(turnId);
  const upper = turnEnd === undefined ? Infinity : turnEnd;
  const knownToolCalls = new Set();
  const priorKnownByTurn = new Map();
  const checkCleanupBefore = Boolean(allowedCompactions?.size && !emptyCompactionSummary);
  const turnFirstIndex = new Map();
  const cleanupTurns = new Set();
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
        const tid = event.turnId ?? "__none__";
        if (!priorKnownByTurn.has(tid)) priorKnownByTurn.set(tid, new Set());
        const rawCleanupCalls = [];
        let lastUserStart = null;
        const prior = toEverosMessagesIndexed(event.entries, event.entryIndices, {
          userId,
          agentId,
          userPrompt: prompts?.[event.turnId],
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
    let rawTargetCleanup = false;
    const rows = toEverosMessagesIndexed(event.entries, event.entryIndices, {
      userId,
      agentId,
      userPrompt: prompts?.[turnId],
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

  let firstCleanupStart = Infinity;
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
  for (let i = turn.length - 1; i >= 0; i -= 1) {
    const payload = turn[i]?.payload ?? {};
    if (payload.type === "message" && payload.role === "assistant" && payload.phase !== "commentary") return true;
    if (payload.type === "message" && payload.role === "user") return false;
  }
  return false;
}

export async function readAllMessages(
  filePath,
  { userId, agentId, prompts, includeCompactions = "all", emptyCompactionSummary = false } = {},
) {
  if (!filePath) return [];
  const scan = await scanCompactions(filePath);
  return scanToTaggedMessages(scan, { userId, agentId, prompts, includeCompactions, emptyCompactionSummary })
    .map((x) => x.message);
}

export async function readConversationBefore(
  filePath,
  { allowedTurns, allowedTurnsPath, maxPairs = 12, prompts, scan: preScanned } = {},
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
    const msgs = toEverosMessages(event.entries, {
      userId: "user",
      agentId: "agent",
      userPrompt: prompts?.[event.turnId],
    });
    for (const m of msgs) {
      if (m.role === "user" && m.content) pairs.push(["user", m.content]);
      else if (m.role === "assistant" && m.content) pairs.push(["agent", m.content]);
    }
  }
  return pairs.slice(-maxPairs * 2);
}

export async function readTurn(filePath, turnId, options = {}) {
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
    const turn = sliceTurn(parseTranscript(text), turnId);
    if (turn.length > latest.length) latest = turn;
    if (looksComplete(turn)) return turn;
    if (attempt < attempts - 1) await sleep(delayMs);
  }
  return latest;
}
