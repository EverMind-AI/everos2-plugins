/** Committed progress is a physical transcript position, not a turn count. */
import { applyCompactionReset, recordCommittedCompactions } from "./compaction.js";
import { STATE_COMMAND_LOCK_TIMEOUT_MS, STATE_MAX_COMMITTED_IDS } from "../../ports/constants.js";
import { mutateState, sessionIdFor } from "#everos/session-store";

function summarizeBatch(entries) {
  let endIndex = -1;
  const compactionIds = [];
  const messageIds = [];
  for (const { entryIndex, compactionId, message } of entries) {
    if (Number.isInteger(entryIndex)) endIndex = Math.max(endIndex, entryIndex);
    if (compactionId) compactionIds.push(compactionId);
    else if (typeof message?.message_id === "string" && message.message_id) messageIds.push(message.message_id);
  }
  return { endIndex, compactionIds, messageIds };
}

function markComplete(next, scan, turnId) {
  if (!turnId) return;
  const previous = scan.turnEnd?.get(next.lastCommittedTurnId) ?? -1;
  if ((scan.turnEnd?.get(turnId) ?? -1) >= previous) next.lastCommittedTurnId = turnId;
}

/** Whether `turnId` in this transcript file has already been fully committed. */
export function isAlreadyCommittedTurn(state, scan, turnId, transcriptPath, tagged = null) {
  if (!turnId || !scan?.fileId || scan.fileId !== state.committedFileId) return false;
  if (state.committedTranscriptPath !== transcriptPath) return false;
  let endIdx = -1;
  if (Array.isArray(tagged)) {
    for (const entry of tagged) {
      if (!entry?.compactionId && Number.isInteger(entry?.entryIndex)) {
        endIdx = Math.max(endIdx, entry.entryIndex);
      }
    }
  }
  if (endIdx < 0) endIdx = scan.turnEnd?.get(turnId);
  if (!Number.isInteger(endIdx) || !Number.isInteger(state.lastCommittedEntryIndex)) return false;
  if (endIdx > state.lastCommittedEntryIndex) return false;
  return state.lastCommittedTurnId === turnId || endIdx < state.lastCommittedEntryIndex;
}

/** Compute the next state from a confirmed batch. Never mutate the caller's snapshot. */
export function advanceCommittedBatch(current, batch, {
  scan, transcriptPath, compactions, resetEngine = false, sync = false, completedTurn, engineSessionId = null,
}) {
  const { endIndex, compactionIds, messageIds } = batch;
  const recorded = recordCommittedCompactions(current, compactionIds, { reset: resetEngine });
  const confirmed = compactionIds.map((id) => compactions.get(id)).filter(Boolean);
  const next = { ...applyCompactionReset(recorded, scan, confirmed).next };
  const sameFile = scan.fileId
    ? current.committedFileId === scan.fileId
    : current.committedTranscriptPath === transcriptPath;
  const late = sameFile && !resetEngine && endIndex < (current.lastCommittedEntryIndex ?? -1);
  if (resetEngine || !sameFile) {
    delete next.lastCommittedTurnId;
    delete next.committedEngineSessionId;
    delete next.committedMessageIds;
  }
  if (resetEngine || !sameFile || endIndex > (current.lastCommittedEntryIndex ?? -1)) {
    next.lastCommittedEntryIndex = endIndex;
    if (transcriptPath) next.committedTranscriptPath = transcriptPath;
    if (scan.fileId) next.committedFileId = scan.fileId;
  }
  if (!late && messageIds.length) {
    const ids = new Set([...(next.committedMessageIds ?? []), ...messageIds]);
    next.committedMessageIds = [...ids].slice(-STATE_MAX_COMMITTED_IDS);
  }
  if (!late) {
    markComplete(next, scan, completedTurn);
    if (engineSessionId) next.committedEngineSessionId = engineSessionId;
  }

  if (next.pendingCompactions?.length) {
    // Sync replays a fixed plan. Automatic capture can also drop points the
    // append-only engine has already passed, even when they were never sent.
    const known = new Set(next.engineCompactions ?? []);
    const remaining = next.pendingCompactions.filter((id) =>
      !known.has(id) && (sync || compactions.get(id)?.entryIndex > endIndex)
    );
    if (remaining.length) next.pendingCompactions = remaining;
    else delete next.pendingCompactions;
  }
  return next;
}

function stillAuthorized(cur, privacyGen, connKey, allowDeferredUpload = false) {
  return (cur.upload || allowDeferredUpload)
    && !cur.targetPaused
    && (cur.privacyGen ?? 0) === privacyGen
    && (!cur.connKey || cur.connKey === connKey);
}

/** Hold the lock only for the state transition, never during HTTP. */
export function createBatchCommitter({
  dataDir, sessionId, privacyGen, connKey, scan, transcriptPath, tagged,
  sync = false, freshEngine = false, onPersistenceFailure, capturedTurn, initialFileId,
  allowDeferredUpload = false,
}) {
  const compactions = new Map((scan?.compactions ?? []).map((c) => [c.id, c]));
  const options = sync ? { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS } : {};
  return (start, end) => {
    const entries = tagged.slice(start, end);
    const batch = summarizeBatch(entries);
    const completedTurn = sync
      ? entries.findLast((t) => t.turnId && batch.endIndex >= (scan.turnEnd.get(t.turnId) ?? Infinity))?.turnId
      : end === tagged.length && capturedTurn;
    const saved = mutateState(dataDir, sessionId, (cur) => {
      if (!stillAuthorized(cur, privacyGen, connKey, allowDeferredUpload)) return null;
      // Ignore callbacks from a previous file generation after another capture rotated it.
      if (!sync && scan?.fileId && cur.committedFileId && cur.committedFileId !== scan.fileId
          && cur.committedFileId !== initialFileId) return null;
      // A host fallback without a physical position must not invent a frontier.
      const next = batch.endIndex < 0 ? { ...cur } : advanceCommittedBatch(cur, batch, {
        scan, transcriptPath, compactions, sync, completedTurn, resetEngine: freshEngine && start === 0,
        engineSessionId: cur.engineSessionId ?? sessionIdFor(sessionId),
      });
      if (capturedTurn && completedTurn) allowContext(next, capturedTurn, transcriptPath);
      return next;
    }, options);
    if (!saved.ok) onPersistenceFailure?.("batch_progress");
    return saved.ok && saved.written;
  };
}

function allowContext(next, turnId, transcriptPath) {
  const samePath = !next.allowedTurnsPath || next.allowedTurnsPath === transcriptPath;
  const base = samePath ? (next.allowedTurns ?? []) : [];
  next.allowedTurns = [...new Set([...base, turnId])];
  if (transcriptPath) next.allowedTurnsPath = transcriptPath;
}

/** A partially saved turn may be used as context without being marked complete. */
export function recordCapturedContext({
  dataDir, sessionId, connKey, privacyGen, turnId, transcriptPath, scan, complete,
}) {
  return mutateState(dataDir, sessionId, (cur) => {
    if (!stillAuthorized(cur, privacyGen, connKey)) return null;
    const next = { ...cur, hasEngineTurns: true };
    if (complete) markComplete(next, scan, turnId);
    if (scan.fileId && cur.committedFileId !== scan.fileId) return null;
    allowContext(next, turnId, transcriptPath);
    return next;
  });
}
