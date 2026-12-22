import { STATE_MAX_COMPACTIONS } from "../../ports/constants.js";
import { mutateState } from "#everos/session-store";

/**
 * Append-only-safe compaction frontier, shared ledger reset, file-generation
 * awareness (for same-path log rotation), positive post-switch Stop
 * authorization, and cumulative compaction counting across `recall`,
 * `capture` (Stop), and `/sync`.
 *
 * Separates two independent notions:
 * 1. `appliedCompactions` + `appliedFileId` + `compactionGen`: which compaction
 *    boundaries have already reset the local context & injection `ledger`.
 *    Shared by every entry point (`recall`, `capture`, `sync`).
 * 2. `engineCompactions` (bounded dedupe set) + `engineCompactionCount`
 *    (unbounded cumulative total): what the engine has confirmed stored.
 */

/**
 * True when local state holds a trusted committed frontier for `scan` (either
 * matching this exact file generation, rotated forward from an earlier tracked
 * file generation, or matching a legacy path/turn frontier). False on a fresh
 * state file (upgrade / new machine), prompting `Stop` to verify `last_seq` on
 * the engine before picking historical compactions.
 */
export function hasTrustedFrontier(state, scan, transcriptPath = null) {
  if (state?.committedFileId && scan?.fileId) return true;
  if (
    Number.isInteger(state?.lastCommittedEntryIndex)
    && state.lastCommittedEntryIndex >= 0
    && (!state.committedTranscriptPath || !transcriptPath || state.committedTranscriptPath === transcriptPath)
  ) {
    return true;
  }
  if (state?.lastCommittedTurnId && scan?.turnEnd?.has(state.lastCommittedTurnId)) return true;
  return false;
}

function fileHeadHash(fileId) {
  if (typeof fileId !== "string") return null;
  const sep = fileId.indexOf(":");
  return sep !== -1 ? fileId.slice(sep + 1) : null;
}

/**
 * Locate the highest physical entryIndex in `scan` that overlaps previously
 * committed history (`lastCommittedTurnId` or `committedMessageIds`). Returns
 * `-1` when no committed anchor appears in `scan`.
 */
function overlapFrontier(scan, state) {
  let best = -1;
  if (state?.lastCommittedTurnId) {
    const tidIdx = scan?.turnEnd?.get(state.lastCommittedTurnId);
    if (Number.isInteger(tidIdx)) best = Math.max(best, tidIdx);
  }
  if (Array.isArray(state?.committedMessageIds) && scan?.messageIndex instanceof Map) {
    for (const mid of state.committedMessageIds) {
      const idx = scan.messageIndex.get(mid);
      if (Number.isInteger(idx)) best = Math.max(best, idx);
    }
  }
  return best;
}

/**
 * True when an interrupted `/sync` has an unresolved write-ahead `syncIntent`
 * for `scan`. Automatic `Stop` must defer until `/sync` finishes recovering so
 * newer turns are never appended ahead of uncommitted batch-2 compactions.
 */
export function hasPendingSyncIntent(state, scan, transcriptPath = null) {
  const intent = state?.syncIntent;
  if (!intent) return false;
  const matchesFile = (intent.fileId && scan?.fileId && intent.fileId === scan.fileId)
    || (!intent.fileId && intent.transcriptPath && intent.transcriptPath === transcriptPath);
  if (!matchesFile) return false;
  const engineSet = new Set(state?.engineCompactions ?? []);
  if (Array.isArray(intent.plannedCompactions) && intent.plannedCompactions.length > 0) {
    return intent.plannedCompactions.some((cid) => !engineSet.has(cid));
  }
  return true;
}

/**
 * Last committed physical JSONL entry index for `scan`.
 *
 * - Never `Math.max`es an exact `lastCommittedEntryIndex` up to a partially
 *   committed turn's `turnEnd`.
 * - When `committedFileId` differs from `scan.fileId`:
 *   1. If `scan` contains an overlapping committed turn/message ID (e.g. a
 *      restored copy of the old log on a new inode), align frontier to that
 *      exact entryIndex so older compactions are skipped.
 *   2. Else if line-0 digest matches the old file (`headHash`), treat it as a
 *      copied old log with unlocatable anchor -> return `Infinity` (fail-safe).
 *   3. Else (distinct first line + zero overlapping committed IDs), treat it as
 *      a genuine brand-new rotated log generation starting at `-1`.
 */
export function frontierIndex(scan, state, transcriptPath = null) {
  if (!scan) return Infinity;

  if (state?.committedFileId && scan.fileId) {
    if (state.committedFileId === scan.fileId) {
      return Number.isInteger(state.lastCommittedEntryIndex) && state.lastCommittedEntryIndex >= 0
        ? state.lastCommittedEntryIndex
        : -1;
    }
    const overlap = overlapFrontier(scan, state);
    if (overlap >= 0) return overlap;
    const oldHead = fileHeadHash(state.committedFileId);
    const newHead = fileHeadHash(scan.fileId);
    if (oldHead && newHead && oldHead === newHead) return Infinity;
    // Genuine brand-new rotated log file: old indices do not apply.
    return -1;
  }

  if (
    Number.isInteger(state?.lastCommittedEntryIndex)
    && state.lastCommittedEntryIndex >= 0
    && (!state.committedTranscriptPath || !transcriptPath || state.committedTranscriptPath === transcriptPath)
  ) {
    return state.lastCommittedEntryIndex;
  }

  if (state?.lastCommittedTurnId) {
    const idx = scan.turnEnd?.get(state.lastCommittedTurnId);
    return idx !== undefined ? idx : Infinity;
  }

  if (state?.hasEngineTurns || state?.wrote) {
    // Existing engine session without a recorded frontier: never guess old compactions.
    return Infinity;
  }
  return -1;
}

/**
 * Compactions strictly after the engine's committed frontier that have not yet
 * been written to the engine.
 */
export function compactionsAfterFrontier(scan, state, transcriptPath = null) {
  if (!scan?.compactions?.length) return [];
  const engineSet = new Set(state?.engineCompactions ?? []);
  const frontier = frontierIndex(scan, state, transcriptPath);
  return scan.compactions.filter((c) => c.entryIndex > frontier && !engineSet.has(c.id));
}

/**
 * Compactions eligible to be emitted during `Stop` for `turnId`.
 *
 * - Normal mode: strictly after the previous committed frontier and up to the
 *   end of `turnId` (including mid-turn compactions).
 * - `onlyMidTurn: true` (resuming an existing engine session with `last_seq > 0`
 *   and no trusted local frontier, e.g. after plugin upgrade or switching
 *   machines): ONLY compactions strictly inside `turnId` (`> turnStart` and
 *   `<= turnEnd`), never uncertain historical compactions from earlier turns.
 */
export function compactionsForTurn(scan, turnId, state, transcriptPath = null, { onlyMidTurn = false } = {}) {
  if (!scan?.compactions?.length) return [];
  const turnEnd = turnId ? scan.turnEnd?.get(turnId) : undefined;
  const upper = turnEnd === undefined ? Infinity : turnEnd;
  if (onlyMidTurn) {
    const turnStart = turnId ? scan.turnStart?.get(turnId) : undefined;
    if (!Number.isInteger(turnStart)) return [];
    const engineSet = new Set(state?.engineCompactions ?? []);
    return scan.compactions.filter(
      (c) => c.entryIndex > turnStart && c.entryIndex <= upper && !engineSet.has(c.id),
    );
  }
  return compactionsAfterFrontier(scan, state, transcriptPath).filter((c) => c.entryIndex <= upper);
}

/**
 * Positive authorization check for `Stop` capture:
 * - If `turnAuth[turnId]` exists, it MUST be explicitly authorized (not denied)
 *   for the current `captureGen` and `connKey`.
 * - Before any privacy switch or protected setup gap, unrecorded turns are allowed.
 * - After any privacy switch (`captureGen > 0`, including `/off -> /on`,
 *   `/sync`, or corrupt-file recovery), an unrecorded turn MUST prove it
 *   started strictly after `state.privacyFloor` for this exact `captureGen`.
 */
export function isTurnAuthorizedForCapture(state, { turnId, captureGen, connKey, transcriptPath, scan }) {
  const recorded = turnId ? state?.turnAuth?.[turnId] : undefined;
  if (recorded) {
    if (recorded.denied === true) return false;
    if (recorded.privacyGen !== captureGen) return false;
    if (recorded.connKey && connKey && recorded.connKey !== connKey) return false;
    return true;
  }
  // A delayed Stop after setup or approval cannot count as consent. Its
  // denial may have been evicted from the bounded per-turn cache.
  if (captureGen === 0 && !state.protectHistory) return true;

  const floor = state?.privacyFloor;
  if (!floor || floor.privacyGen !== captureGen) return false;
  if (!transcriptPath || floor.path !== transcriptPath) return false;
  const turnStartIdx = turnId ? scan?.turnStart?.get(turnId) : undefined;
  if (!Number.isInteger(turnStartIdx)) return false;

  // Require the EXACT same file generation as `privacyFloor`: if the log file
  // did not exist at /on time, rotated, or was restored/replaced, old entries
  // cannot be distinguished from post-switch turns without per-turn `turnAuth`.
  if (floor.fileId && scan?.fileId) {
    return floor.fileId === scan.fileId && turnStartIdx > floor.entryIndex;
  }
  if (Number.isFinite(floor.ino) && Number.isFinite(scan?.ino)) {
    return floor.ino === scan.ino && turnStartIdx > floor.entryIndex;
  }
  return false;
}

/**
 * Apply local context / ledger reset for any compaction in `candidateComps`
 * strictly newer than every compaction already applied locally in the same file
 * generation (or any unseen compaction after a file-generation rotation).
 */
export function applyCompactionReset(cur, scan, candidateComps) {
  if (!candidateComps?.length) return { next: cur, reset: false };
  const applied = new Set(cur.appliedCompactions ?? []);
  const sameFileGen = !cur.appliedFileId || !scan?.fileId || cur.appliedFileId === scan.fileId;
  let maxAppliedIdx = -1;
  if (sameFileGen) {
    for (const c of scan?.compactions ?? []) {
      if (applied.has(c.id) && c.entryIndex > maxAppliedIdx) maxAppliedIdx = c.entryIndex;
    }
  }
  const fresh = candidateComps.filter((c) => !applied.has(c.id) && c.entryIndex > maxAppliedIdx);
  if (fresh.length === 0) return { next: cur, reset: false };

  const appliedCompactions = [...(cur.appliedCompactions ?? []), ...fresh.map((c) => c.id)].slice(-STATE_MAX_COMPACTIONS);
  const next = {
    ...cur,
    compactionGen: (cur.compactionGen ?? 0) + 1,
    appliedCompactions,
    ...(scan?.fileId ? { appliedFileId: scan.fileId } : {}),
  };
  delete next.ledger;
  return { next, reset: true };
}

/**
 * Merge newly confirmed engine compaction ids into both the bounded dedupe set
 * and the unbounded cumulative `engineCompactionCount`.
 */
export function recordCommittedCompactions(cur, committedIds, { reset = false } = {}) {
  const unique = [...new Set((committedIds ?? []).filter((id) => typeof id === "string" && id))];
  if (reset) {
    const next = { ...cur };
    if (unique.length > 0) {
      next.engineCompactions = unique.slice(-STATE_MAX_COMPACTIONS);
      next.engineCompactionCount = unique.length;
    } else {
      delete next.engineCompactions;
      delete next.engineCompactionCount;
    }
    return next;
  }
  if (unique.length === 0) return cur;
  const prevList = cur.engineCompactions ?? [];
  const prevSet = new Set(prevList);
  const added = unique.filter((id) => !prevSet.has(id));
  if (added.length === 0) return cur;
  const prevCount = Math.max(cur.engineCompactionCount ?? 0, prevList.length);
  return {
    ...cur,
    engineCompactions: [...prevList, ...added].slice(-STATE_MAX_COMPACTIONS),
    engineCompactionCount: prevCount + added.length,
  };
}

/**
 * Observe the transcript during UserPromptSubmit (`recall`): if a compaction
 * strictly newer than the committed frontier (and strictly after every locally
 * applied compaction in the same file generation) occurred, advance
 * `compactionGen`, clear `ledger`, and record it in `appliedCompactions` /
 * `pendingCompactions`.
 */
export function observeCompactionsInRecall(dataDir, hostSessionId, scan, transcriptPath = null) {
  if (!scan?.compactions?.length) return { changed: false };
  let changed = false;
  const res = mutateState(dataDir, hostSessionId, (cur) => {
    const frontier = frontierIndex(scan, cur, transcriptPath);
    const engineSet = new Set(cur.engineCompactions ?? []);
    const candidates = scan.compactions.filter((c) => c.entryIndex > frontier);
    const { next: afterReset, reset } = applyCompactionReset(cur, scan, candidates);
    const submittable = candidates.filter((c) => !engineSet.has(c.id)).map((c) => c.id);
    const prevPending = new Set(afterReset.pendingCompactions ?? []);
    const newPending = submittable.filter((id) => !prevPending.has(id));
    if (!reset && newPending.length === 0) return null;

    changed = reset;
    const pendingCompactions = [...new Set([...(afterReset.pendingCompactions ?? []), ...newPending])];
    return {
      ...afterReset,
      ...(pendingCompactions.length > 0 ? { pendingCompactions } : {}),
    };
  });
  return { ok: res.ok, changed, state: res.state };
}

/**
 * Number of compactions to report in the AgentMemory query envelope: unbounded
 * cumulative confirmed engine count plus pending tail compactions not yet
 * written to the engine.
 */
export function compactionCountForEngine(state) {
  const engineList = state?.engineCompactions ?? [];
  const engineSet = new Set(engineList);
  const confirmed = Math.max(state?.engineCompactionCount ?? 0, engineList.length);
  let pending = 0;
  for (const id of state?.pendingCompactions ?? []) {
    if (!engineSet.has(id)) pending += 1;
  }
  return confirmed + pending;
}

/**
 * Decide which compaction ids `/everos:sync` may include for a transcript.
 *
 * - Fresh/empty engine session (`engineLastSeq === 0`): include all compactions.
 * - Trusted local frontier (same file OR trusted same-path rotation whose
 *   frontier is `-1`): include every unseen compaction strictly past frontier.
 * - Interrupted `/sync` recovery (`state.syncIntent` written BEFORE batch 1):
 *   when batch 1 committed remotely but local post-batch persistence failed,
 *   honor the recorded `syncIntent` so retrying never drops batch-2 compactions.
 * - Existing engine session with unknown local frontier (e.g. upgrade / new
 *   machine): include none so historical compactions are never appended to tail.
 */
export function syncCompactionPolicy(scan, state, { engineLastSeq, transcriptPath = null }) {
  if (!scan?.compactions?.length) return new Set();
  if (engineLastSeq === 0) {
    return new Set(scan.compactions.map((c) => c.id));
  }
  const engineSet = new Set(state?.engineCompactions ?? []);

  // Check unresolved write-ahead `syncIntent` FIRST so an interrupted /sync
  // always recovers its planned compactions on retry.
  const intent = state?.syncIntent;
  const intentMatches = Boolean(
    intent && (
      (intent.fileId && scan.fileId && intent.fileId === scan.fileId)
      || (!intent.fileId && intent.transcriptPath && intent.transcriptPath === transcriptPath)
    ),
  );
  if (intentMatches) {
    if (intent.engineLastSeqAtStart === 0) {
      return new Set(scan.compactions.filter((c) => !engineSet.has(c.id)).map((c) => c.id));
    }
    if (Number.isInteger(intent.frontierBefore) && intent.frontierBefore >= -1) {
      return new Set(
        scan.compactions
          .filter((c) => c.entryIndex > intent.frontierBefore && !engineSet.has(c.id))
          .map((c) => c.id),
      );
    }
  }

  if (hasTrustedFrontier(state, scan, transcriptPath)) {
    const frontier = frontierIndex(scan, state, transcriptPath);
    if (!Number.isFinite(frontier)) return new Set();
    return new Set(
      scan.compactions
        .filter((c) => c.entryIndex > frontier && !engineSet.has(c.id))
        .map((c) => c.id),
    );
  }

  return new Set();
}
