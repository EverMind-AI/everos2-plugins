import {
  applyCompactionReset,
  compactionsForTurn,
  hasPendingSyncIntent,
  hasTrustedFrontier,
  isTurnAuthorizedForCapture,
} from "./compaction.js";
import { connectionKey, mutateState, readStateDetail } from "#everos/session-store";
import { captureEnabled, recordingEnabled } from "./session-policy.js";

// Without a transcript, use the recording decision saved for this prompt.
// A later reply cannot inherit permission from a new connection or turn.
export function pairedTurnGuard(state, turnId, config) {
  const connKey = connectionKey(config);
  const privacyGen = state.privacyGen ?? 0;
  if (!recordingEnabled(state) || state.targetPaused || !connKey || state.connKey !== connKey ||
      state.turnAuth?.[turnId]?.connKey !== connKey ||
      !isTurnAuthorizedForCapture(state, { turnId, captureGen: privacyGen, connKey })) return null;
  return { ok: true, state, connKey, privacyGen };
}

/**
 * Check whether an automatic capture is authorized under current state (upload,
 * connection scope, privacy generation, and pending syncIntent WAL).
 */
export function prepareCaptureGuard(dataDir, sessionId, config, { turnId = null, scan = null, transcriptPath = null } = {}) {
  if (scan?.lastUserWasCommand) return { ok: false, reason: "control_command" };
  const detail = readStateDetail(dataDir, sessionId);
  if (!captureEnabled(detail)) return { ok: false, reason: "upload_off_or_unreadable" };
  const state = detail.state;
  const connKey = connectionKey(config);
  if (connKey && state.connKey && state.connKey !== connKey) {
    return { ok: false, reason: "connection_changed" };
  }
  if (scan && hasPendingSyncIntent(state, scan, transcriptPath)) {
    return { ok: false, reason: "pending_sync_intent" };
  }
  const captureGen = state.privacyGen ?? 0;
  // Without a transcript a saved decision is the only proof after a
  // privacy change. A missing scan cannot waive the turn check.
  if (turnId) {
    const allowed = isTurnAuthorizedForCapture(state, { turnId, captureGen, connKey, transcriptPath, scan });
    if (!allowed) return { ok: false, reason: "turn_not_authorized" };
  }
  return { ok: true, state, connKey, privacyGen: captureGen };
}

/**
 * Authorize a disk transcript turn when the host's recall/turnAuth identifier
 * (authTurnId) differs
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
export function authorizeDiskTurn(
  dataDir,
  sessionId,
  config,
  { guard, scan, transcriptPath, diskTurnId, authTurnId, expected = "", actual = "" },
) {
  if (!scan || !diskTurnId) return { ok: false, reason: "no_disk_turn" };
  if (!guard?.ok) return { ok: false, reason: "turn_not_authorized" };
  const now = readStateDetail(dataDir, sessionId);
  if (!captureEnabled(now) || (now.state.privacyGen ?? 0) !== guard.privacyGen ||
      (guard.connKey && now.state.connKey && guard.connKey !== now.state.connKey)) {
    return { ok: false, reason: "capture_changed" };
  }
  if (diskTurnId === authTurnId) return { ok: true };
  const diskGuard = prepareCaptureGuard(dataDir, sessionId, config, {
    turnId: diskTurnId,
    scan,
    transcriptPath,
  });
  if (diskGuard.ok) return { ok: true };
  if (diskGuard.reason !== "turn_not_authorized") return diskGuard;
  const state = now.state;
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
 * Reset the local ledger once per observed compaction.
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
