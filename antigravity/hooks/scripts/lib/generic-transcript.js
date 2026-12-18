import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { parseCommand } from "./command-input.js";
import {
  applyCompactionReset,
  compactionsForTurn,
  hasPendingSyncIntent,
  hasTrustedFrontier,
  isTurnAuthorizedForCapture,
} from "./compaction.js";
import {
  extractText,
  parseTimestampMs,
  redactInviteCodes,
  stableMessageId,
  stripInjectedEverosContext,
  toEverosTurnMessages,
} from "./generic-turn.js";
import { hasMemoryCleanupCall } from "./credentials.js";
import { AGENT_NAME } from "./constants.js";
import { connectionKey, mutateState, readStateDetail } from "./state.js";


function lineDigest(text) {
  return createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 16);
}

/** Stable file identity `<ino>:<first-line-digest>` for disk transcripts. */
export function fileIdentity(ino, rawText) {
  if (!Number.isFinite(ino)) return null;
  const first = String(rawText ?? "").split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  return `${ino}:${first ? lineDigest(first.trim()) : "empty"}`;
}

/** Empty scan structure matching the canonical transcript contract. */
export function emptyScan(fileId = null, ino = null) {
  return {
    compactions: [],
    events: [],
    turnOrder: [],
    turnStart: new Map(),
    turnEnd: new Map(),
    messageIndex: new Map(),
    lastEntryIndex: -1,
    fileId,
    ino,
    baseTs: undefined,
    turnKey: "history",
  };
}

function shouldIncludeCompaction(compaction, policy) {
  if (policy === "none") return false;
  if (policy === "all" || policy === undefined) return true;
  if (policy instanceof Set) return policy.has(compaction.id);
  if (typeof policy === "function") return Boolean(policy(compaction));
  return false;
}

/**
 * Convert an ordered array of normalized host events (`user`, `assistant`,
 * `tool` / `toolResult`, `compaction`) into the canonical `scan` structure used
 * by `recall.js`, `compaction.js`, and `sync-history.js`.
 */
export function buildScanFromRaw(
  rawEvents,
  { fileId = null, ino = null, baseTs, turnKey = "history", agentId = AGENT_NAME } = {},
) {
  const items = Array.isArray(rawEvents) ? rawEvents : [];
  const compactions = [];
  const events = [];
  const turnOrder = [];
  const turnStart = new Map();
  const turnEnd = new Map();
  const messageIndex = new Map();
  const seenTurns = new Set();

  let anchorTs = parseTimestampMs(baseTs);
  if (anchorTs === undefined) {
    for (const m of items) {
      const parsed = parseTimestampMs(m?.ts);
      if (parsed !== undefined) {
        anchorTs = parsed;
        break;
      }
    }
  }
  if (anchorTs === undefined) anchorTs = Date.now();

  let currentTurnId = null;
  let turnSeq = 0;
  let lastUserWasCommand = false;
  let currentSeg = null;
  let lastTs = null;
  let lastEntryIndex = -1;

  const flushSeg = () => {
    if (currentSeg && currentSeg.entries.length > 0) {
      events.push(currentSeg);
    }
    currentSeg = null;
  };

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (!item || typeof item !== "object") continue;
    const entryIndex = Number.isInteger(item.entryIndex) ? item.entryIndex : idx;
    lastEntryIndex = Math.max(lastEntryIndex, entryIndex);
    const role = String(item.role ?? "").toLowerCase();
    const parsedTs = parseTimestampMs(item.ts);
    const rawTs = parsedTs !== undefined ? parsedTs : (lastTs !== null ? lastTs + 1 : anchorTs);
    const ts = lastTs !== null && rawTs <= lastTs ? lastTs + 1 : rawTs;
    lastTs = ts;

    if (role === "compaction") {
      flushSeg();
      const summary = redactInviteCodes(extractText(item.summary ?? item.content ?? ""));
      const id = stableMessageId("cmp", item.id ?? `${turnKey}:cmp:${entryIndex}:${ts}`);
      const compaction = { id, entryIndex, ts, summary };
      compactions.push(compaction);
      events.push({ kind: "compaction", compaction });
      messageIndex.set(id, entryIndex);
      if (currentTurnId) {
        turnEnd.set(currentTurnId, Math.max(turnEnd.get(currentTurnId) ?? entryIndex, entryIndex));
      }
      continue;
    }

    if (role === "user") {
      const text = stripInjectedEverosContext(extractText(item.content));
      if (!text) continue;
      // Preserve the raw boundary so a command's Stop never replays the prior turn.
      lastUserWasCommand = Boolean(parseCommand(text));
      if (lastUserWasCommand) continue;
      turnSeq += 1;
      const tid = String(item.turnId ?? item.id ?? `${turnKey}:t${turnSeq}`);
      if (tid !== currentTurnId) {
        flushSeg();
        currentTurnId = tid;
        if (!seenTurns.has(tid)) {
          seenTurns.add(tid);
          turnOrder.push(tid);
          turnStart.set(tid, entryIndex);
        }
      }
      turnEnd.set(currentTurnId, Math.max(turnEnd.get(currentTurnId) ?? entryIndex, entryIndex));
      if (!currentSeg || currentSeg.turnId !== currentTurnId) {
        flushSeg();
        currentSeg = { kind: "segment", turnId: currentTurnId, startIndex: entryIndex, entries: [], entryIndices: [] };
      }
      currentSeg.entries.push({ ...item, ts });
      currentSeg.entryIndices.push(entryIndex);
      const preview = toEverosTurnMessages([{ ...item, ts }], { userId: "user", agentId, turnKey, baseTs: ts, filterCleanup: false });
      for (const m of preview) messageIndex.set(m.message_id, entryIndex);
      continue;
    }

    if (role === "assistant" || role === "tool" || role === "toolresult") {
      const tid = item.turnId ? String(item.turnId) : currentTurnId;
      if (tid && !seenTurns.has(tid)) {
        seenTurns.add(tid);
        turnOrder.push(tid);
        turnStart.set(tid, entryIndex);
      }
      if (tid) {
        currentTurnId = tid;
        turnEnd.set(tid, Math.max(turnEnd.get(tid) ?? entryIndex, entryIndex));
      }
      if (!currentSeg || currentSeg.turnId !== currentTurnId) {
        flushSeg();
        currentSeg = { kind: "segment", turnId: currentTurnId, startIndex: entryIndex, entries: [], entryIndices: [] };
      }
      currentSeg.entries.push({ ...item, ts });
      currentSeg.entryIndices.push(entryIndex);
      const preview = toEverosTurnMessages([{ ...item, ts }], { userId: "user", agentId, turnKey, baseTs: ts, filterCleanup: false });
      for (const m of preview) messageIndex.set(m.message_id, entryIndex);
    }
  }
  flushSeg();

  return {
    compactions,
    events,
    turnOrder,
    lastUserWasCommand,
    turnStart,
    turnEnd,
    messageIndex,
    lastEntryIndex,
    fileId,
    ino,
    baseTs: anchorTs,
    turnKey,
  };
}

export function compactionMessage(compaction, { empty = false } = {}) {
  return {
    message_id: compaction.id,
    role: "compaction",
    sender_id: "system",
    content: empty ? "" : redactInviteCodes(compaction.summary ?? ""),
    timestamp: compaction.ts,
  };
}

function collectSegmentRows(
  event,
  { userId, agentId, turnKey, knownToolCalls, scan, turnFirstIndex, cleanupTurns, anon },
) {
  const out = [];
  if (event.turnId && !turnFirstIndex.has(event.turnId)) {
    turnFirstIndex.set(event.turnId, scan?.turnStart?.get(event.turnId) ?? event.startIndex);
  }
  let lastTs = null;
  for (let i = 0; i < event.entries.length; i += 1) {
    const entry = event.entries[i];
    const entryIndex = event.entryIndices[i];
    const rawRole = String(entry?.role ?? "").toLowerCase();
    let logicalTurnId;
    if (event.turnId) {
      logicalTurnId = event.turnId;
    } else {
      if (rawRole === "user" || !anon.id) {
        anon.seq += 1;
        anon.id = `\0anon:${anon.seq}`;
      }
      logicalTurnId = anon.id;
    }
    const prevFirst = turnFirstIndex.get(logicalTurnId);
    if (prevFirst === undefined || entryIndex < prevFirst) {
      turnFirstIndex.set(logicalTurnId, entryIndex);
    }
    if (hasMemoryCleanupCall(entry)) cleanupTurns.add(logicalTurnId);

    const msgs = toEverosTurnMessages([entry], {
      userId,
      agentId,
      turnKey: `${turnKey}:${entryIndex}`,
      baseTs: entry.ts ?? (lastTs !== null ? lastTs + 1 : undefined),
      filterCleanup: false,
    });
    for (const msg of msgs) {
      if (lastTs !== null && msg.timestamp <= lastTs) {
        msg.timestamp = lastTs + 1;
      }
      lastTs = msg.timestamp;
      if (msg.role === "assistant") {
        for (const tc of msg.tool_calls ?? []) knownToolCalls.add(tc.id);
      } else if (msg.role === "tool" && knownToolCalls.size > 0 && !knownToolCalls.has(msg.tool_call_id)) {
        continue;
      }
      if (hasMemoryCleanupCall(msg)) cleanupTurns.add(logicalTurnId);
      out.push({
        row: { message: msg, entryIndex, turnId: event.turnId, compactionId: null },
        logicalTurnId,
      });
    }
  }
  return out;
}

/** Lowest physical entryIndex of any turn in `scan` that invoked a memory cleanup/audit/edit tool, or `Infinity`. */
export function firstCleanupStartIndex(scan) {
  if (!scan?.events?.length) return Infinity;
  const turnFirstIndex = new Map();
  const cleanupTurns = new Set();
  const knownByTurn = new Map();
  const turnKey = scan.turnKey ?? "history";
  const anon = { id: null, seq: 0 };

  for (const event of scan.events) {
    if (event.kind === "compaction") continue;
    if (event.turnId) anon.id = null;
    const tid = event.turnId ?? "__none__";
    if (!knownByTurn.has(tid)) knownByTurn.set(tid, new Set());
    collectSegmentRows(event, {
      userId: "user",
      agentId: AGENT_NAME,
      turnKey,
      knownToolCalls: knownByTurn.get(tid),
      scan,
      turnFirstIndex,
      cleanupTurns,
      anon,
    });
  }

  let firstCleanupStart = Infinity;
  for (const tid of cleanupTurns) {
    firstCleanupStart = Math.min(firstCleanupStart, turnFirstIndex.get(tid) ?? Infinity);
  }
  return firstCleanupStart;
}

/** Whether any entry in `turnId` invokes a memory cleanup/audit/edit tool. */
export function isCleanupTurn(scan, turnId) {
  if (!scan || !turnId) return false;
  for (const event of scan.events ?? []) {
    if (event.kind === "compaction" || event.turnId !== turnId) continue;
    for (const entry of event.entries ?? []) {
      if (hasMemoryCleanupCall(entry)) return true;
      const msgs = toEverosTurnMessages([entry], { filterCleanup: false });
      if (msgs.some(hasMemoryCleanupCall)) return true;
    }
  }
  return false;
}

/**
 * Convert a generic `scan` into tagged `{ message, entryIndex, turnId, compactionId }`
 * items in exact physical event order.
 */
export function scanToTaggedMessages(
  scan,
  { userId = "user", agentId = AGENT_NAME, includeCompactions = "all", emptyCompactionSummary = false } = {},
) {
  const staged = [];
  const knownByTurn = new Map();
  const turnFirstIndex = new Map();
  const cleanupTurns = new Set();
  const turnKey = scan?.turnKey ?? "history";
  const anon = { id: null, seq: 0 };

  for (const event of scan?.events ?? []) {
    if (event.kind === "compaction") {
      staged.push({ kind: "compaction", compaction: event.compaction });
      continue;
    }
    if (event.turnId) anon.id = null;
    const tid = event.turnId ?? "__none__";
    if (!knownByTurn.has(tid)) knownByTurn.set(tid, new Set());
    const collected = collectSegmentRows(event, {
      userId,
      agentId,
      turnKey,
      knownToolCalls: knownByTurn.get(tid),
      scan,
      turnFirstIndex,
      cleanupTurns,
      anon,
    });
    for (const item of collected) {
      staged.push({ kind: "message", row: item.row, logicalTurnId: item.logicalTurnId });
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
      out.push(item.row);
    }
  }
  return out;
}

/**
 * Convert one turn (`turnId`) plus any eligible compactions up to its end into
 * tagged items in exact physical event order.
 */
export function turnToTaggedMessages(
  scan,
  turnId,
  { userId = "user", agentId = AGENT_NAME, allowedCompactions = new Set(), emptyCompactionSummary = false } = {},
) {
  if (!turnId) {
    return scanToTaggedMessages(scan, {
      userId,
      agentId,
      includeCompactions: allowedCompactions,
      emptyCompactionSummary,
    });
  }
  const staged = [];
  const turnEnd = scan?.turnEnd?.get(turnId);
  const upper = turnEnd === undefined ? Infinity : turnEnd;
  const knownToolCalls = new Set();
  const priorKnownByTurn = new Map();
  const turnKey = scan?.turnKey ?? "history";
  const checkCleanupBefore = Boolean(allowedCompactions?.size && !emptyCompactionSummary);
  const turnFirstIndex = new Map();
  const cleanupTurns = new Set();
  const anon = { id: null, seq: 0 };

  for (const event of scan?.events ?? []) {
    if (event.kind === "compaction") {
      if (event.compaction.entryIndex <= upper && allowedCompactions.has(event.compaction.id)) {
        staged.push({ kind: "compaction", compaction: event.compaction });
      }
      continue;
    }
    if (event.turnId) anon.id = null;
    if (event.turnId !== turnId) {
      if (checkCleanupBefore && event.startIndex <= upper) {
        const tid = event.turnId ?? "__none__";
        if (!priorKnownByTurn.has(tid)) priorKnownByTurn.set(tid, new Set());
        collectSegmentRows(event, {
          userId,
          agentId,
          turnKey,
          knownToolCalls: priorKnownByTurn.get(tid),
          scan,
          turnFirstIndex,
          cleanupTurns,
          anon,
        });
      }
      continue;
    }
    const collected = collectSegmentRows(event, {
      userId,
      agentId,
      turnKey,
      knownToolCalls,
      scan,
      turnFirstIndex,
      cleanupTurns,
      anon,
    });
    for (const item of collected) {
      staged.push({ kind: "message", row: item.row });
    }
  }
  if (cleanupTurns.has(turnId)) return [];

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
    return item.row;
  });
}

/**
 * Read recent `(user | agent, text)` pairs strictly after the latest compaction
 * AND strictly limited to `allowedTurns` (privacy contract).
 */
export function readConversationBeforeFromScan(
  scan,
  { allowedTurns, allowedTurnsPath, transcriptPath, maxPairs = 12 } = {},
) {
  if (!scan || !Array.isArray(allowedTurns) || allowedTurns.length === 0) return [];
  if (allowedTurnsPath && transcriptPath && allowedTurnsPath !== transcriptPath) return [];
  const allowed = new Set(allowedTurns);
  const lastCompactionIdx = scan.compactions.length > 0 ? scan.compactions.at(-1).entryIndex : -1;
  const pairs = [];
  for (const event of scan.events) {
    if (event.kind !== "segment" || !event.turnId || !allowed.has(event.turnId)) continue;
    if (event.startIndex <= lastCompactionIdx) continue;
    const msgs = toEverosTurnMessages(event.entries, { userId: "user", agentId: "agent", turnKey: scan.turnKey });
    for (const m of msgs) {
      if (m.role === "user" && m.content) pairs.push(["user", m.content]);
      else if (m.role === "assistant" && m.content) pairs.push(["agent", m.content]);
    }
  }
  return pairs.slice(-maxPairs * 2);
}

/** Compute a privacy floor for disk transcripts (or null when the file does not exist). */
export async function diskTranscriptFloor(filePath, scanFn) {
  if (!filePath) return null;
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return null;
  }
  const scan = await scanFn(filePath);
  return {
    path: filePath,
    ino: stat.ino,
    ...(scan.fileId ? { fileId: scan.fileId } : {}),
    entryIndex: scan.lastEntryIndex,
    size: stat.size,
  };
}

/** Compute a privacy floor for in-memory session transcripts. */
export function memoryTranscriptFloor(sessionKey, scan) {
  if (!sessionKey) return null;
  return {
    path: sessionKey,
    ...(scan?.fileId ? { fileId: scan.fileId } : {}),
    entryIndex: scan?.lastEntryIndex ?? -1,
  };
}

/**
 * Check whether an automatic capture is authorized under current state (upload,
 * connection scope, privacy generation, and pending syncIntent WAL).
 */
export function prepareCaptureGuard(dataDir, sessionId, config, { turnId = null, scan = null, transcriptPath = null } = {}) {
  if (scan?.lastUserWasCommand) return { ok: false, reason: "control_command" };
  const detail = readStateDetail(dataDir, sessionId);
  if (!detail.ok || !detail.state.upload) return { ok: false, reason: "upload_off_or_unreadable" };
  const state = detail.state;
  const connKey = connectionKey(config);
  if (connKey && state.connKey && state.connKey !== connKey) {
    return { ok: false, reason: "connection_changed" };
  }
  if (scan && hasPendingSyncIntent(state, scan, transcriptPath)) {
    return { ok: false, reason: "pending_sync_intent" };
  }
  const captureGen = state.privacyGen ?? 0;
  if (turnId && scan) {
    const allowed = isTurnAuthorizedForCapture(state, { turnId, captureGen, connKey, transcriptPath, scan });
    if (!allowed) return { ok: false, reason: "turn_not_authorized" };
  }
  return { ok: true, state, connKey, privacyGen: captureGen };
}

function firstUserPromptForTurn(scan, turnId) {
  if (!scan?.events || !turnId) return "";
  for (const ev of scan.events) {
    if (ev.kind !== "segment" || ev.turnId !== turnId) continue;
    for (const entry of ev.entries ?? []) {
      if (String(entry.role ?? "").toLowerCase() === "user") {
        const text = stripInjectedEverosContext(extractText(entry.content)).trim();
        if (text) return text;
      }
    }
  }
  return "";
}

/**
 * Authorize a disk transcript turn when the host's recall/turnAuth identifier
 * (`authTurnId`, e.g. Cursor `generation_id` or Antigravity `turnSig`) differs
 * from the transcript's disk turn identifier (`diskTurnId`).
 *
 * Precedence:
 * 1. Exact match or standard `prepareCaptureGuard` pass (covers `privacyGen=0`,
 *    explicit `turnAuth[diskTurnId]`, and turns strictly past `privacyFloor`).
 * 2. Hard deny if `diskTurnId` was explicitly denied or falls at/before an
 *    active same-file `privacyFloor`.
 * 3. When no same-file `privacyFloor` exists (e.g. `/personal`, `/confirm`, or
 *    early `/off -> /on` ran before the transcript file existed), `guard.ok`
 *    already proved `authTurnId` is authorized for this `privacyGen`: allow the
 *    disk turn only when its user prompt matches `expectedPrompt`.
 */
export function isDiskTurnAuthorized(
  dataDir,
  sessionId,
  config,
  { guard, scan, transcriptPath, diskTurnId, authTurnId, expectedPrompt = "" },
) {
  if (!scan || !diskTurnId) return { ok: false, reason: "no_disk_turn" };
  if (diskTurnId === authTurnId) return { ok: true };
  const diskGuard = prepareCaptureGuard(dataDir, sessionId, config, {
    turnId: diskTurnId,
    scan,
    transcriptPath,
  });
  if (diskGuard.ok) return { ok: true };
  const state = guard.state;
  if (state?.turnAuth?.[diskTurnId]?.denied === true) {
    return { ok: false, reason: "disk_turn_denied" };
  }
  const floor = state?.privacyFloor;
  const sameFileFloor = Boolean(
    floor
    && floor.privacyGen === guard.privacyGen
    && transcriptPath
    && floor.path === transcriptPath
    && (
      (floor.fileId && scan.fileId && floor.fileId === scan.fileId)
      || (Number.isFinite(floor.ino) && Number.isFinite(scan.ino) && floor.ino === scan.ino)
    )
  );
  if (sameFileFloor) {
    return { ok: false, reason: "disk_turn_before_privacy_floor" };
  }
  const expected = stripInjectedEverosContext(String(expectedPrompt ?? "")).trim();
  const actual = firstUserPromptForTurn(scan, diskTurnId);
  if (expected && actual && expected === actual) {
    return { ok: true };
  }
  return { ok: false, reason: diskGuard.reason };
}

/**
 * Select eligible compactions for a captured turn (respecting trusted frontier
 * and post-off summary redaction).
 */
export function selectTurnCompactions(scan, turnId, state, transcriptPath) {
  const trusted = hasTrustedFrontier(state, scan, transcriptPath);
  const onlyMidTurn = !trusted && Boolean(state?.hasEngineTurns || state?.wrote);
  const eligible = compactionsForTurn(scan, turnId, state, transcriptPath, { onlyMidTurn });
  return {
    allowedIds: new Set(eligible.map((c) => c.id)),
    emptySummary: Boolean(state?.hadOffGap),
  };
}

/**
 * Record an observed host compaction event (e.g. OpenCode `session.compacted`,
 * Pi `session_before_compact`, Cursor `preCompact`), clearing the local
 * AgentMemory ledger and bumping `compactionGen` idempotently.
 */
export function observeHostCompaction(dataDir, sessionId, compaction, { fileId = null, connKey = null, scan = null } = {}) {
  if (!compaction?.id) return { changed: false };
  let changed = false;
  const effectiveScan = scan ?? { compactions: [compaction], fileId };
  mutateState(dataDir, sessionId, (cur) => {
    if (connKey && cur.connKey && cur.connKey !== connKey) return null;
    const res = applyCompactionReset(cur, effectiveScan, [compaction]);
    if (!res.reset) return null;
    changed = true;
    return res.next;
  });
  return { changed };
}
