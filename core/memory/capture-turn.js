import { isConnected } from "#everos/configuration";
import { writeCapturedTurn } from "./generic-capture.js";
import {
  compactionsForTurn,
  hasPendingSyncIntent,
  hasTrustedFrontier,
  isTurnAuthorizedForCapture,
} from "./compaction.js";
import { isAlreadyCommittedTurn, recordCapturedContext } from "./progress.js";
import { beginLiveRead } from "./recording.js";
import { deadline } from "#everos/memory-client";
import { ensureSessionDetail } from "./session.js";
import {
  engineSessionIdFor,
  mutateState,
  readStateDetail,
  sessionIdFor,
  updateState,
} from "#everos/session-store";
import { AGENT_NAME, CAPTURE_DEADLINE_MS } from "../../ports/constants.js";

// The host supplies the turn reader. Check recording before invoking it,
// after reading the transcript and again before committing each batch.
export async function captureTurn({ id: sessionId, transcript: rawTranscriptPath, cwd, turn: requestedTurn, primary = true },
  { config, debug }, reader) {
  const transcriptPath = typeof rawTranscriptPath === "string" && rawTranscriptPath.trim() ? rawTranscriptPath : null;
  if (primary === false) {
    debug("subagent session; skipping capture");
    return undefined;
  }
  if (transcriptPath && await reader.isSubagent?.(transcriptPath)) {
    debug("subagent transcript; skipping capture");
    return undefined;
  }
  const initDetail = sessionId ? readStateDetail(config.dataDir, sessionId) : { ok: true, state: { upload: true } };
  if (!initDetail.ok) {
    debug("session state is unreadable; skipping capture for safety");
    return undefined;
  }
  if (sessionId && transcriptPath) updateState(config.dataDir, sessionId, { transcriptPath });
  if (sessionId && !initDetail.state.upload) {
    const turn = requestedTurn;
    if (initDetail.state.requestedRead) {
      mutateState(config.dataDir, sessionId, cur => !turn || turn === cur.requestedRead
        ? { ...cur, requestedRead: undefined } : null);
    }
    debug("upload is off for this session; the turn is not sent");
    return undefined;
  }
  if (!isConnected(config)) return undefined;
  if (!sessionId || !transcriptPath) {
    debug(`missing session or transcript: id=${sessionId} transcript=${transcriptPath}`);
    return undefined;
  }

  const captureSignal = deadline(CAPTURE_DEADLINE_MS);
  const start = await beginLiveRead({
    config, hostSessionId: sessionId, cwd, turnId: requestedTurn, signal: captureSignal, debug,
    reportDenied: true, resolveWorkspace: reader.resolveWorkspace,
  });
  if (!start) return undefined;
  const { client, connKey, stillCurrent } = start;
  cwd = start.cwd;

  const turnId = await reader.resolveTurn(transcriptPath);
  if (!turnId || !stillCurrent()) return;
  if (start.state.turnAuth?.[turnId] && !isTurnAuthorizedForCapture(start.state,
    { turnId, captureGen: start.privacyGen, connKey })) return;
  const { readTurn, scanCompactions, turnToTaggedMessages } = reader;
  const turn = await readTurn(transcriptPath, turnId);
  if (turn.length === 0) {
    debug(`nothing to capture for ${turnId}`);
    return undefined;
  }

  const beforeDetail = readStateDetail(config.dataDir, sessionId);
  if (!beforeDetail.ok || !stillCurrent(beforeDetail.state)) {
    debug("upload turned off or state unreadable before send; aborting capture");
    return undefined;
  }
  const stateBefore = beforeDetail.state;
  const captureGen = stateBefore.privacyGen ?? 0;

  const scan = await scanCompactions(transcriptPath);

  if (!isTurnAuthorizedForCapture(stateBefore, { turnId, captureGen, connKey, transcriptPath, scan })) {
    debug(`aborting unauthorized or stale turn for ${turnId}`);
    return undefined;
  }

  if (hasPendingSyncIntent(stateBefore, scan, transcriptPath)) {
    debug(`deferring capture for ${turnId}: interrupted /sync still pending recovery`);
    return undefined;
  }

  const userPrompt = reader.prompt?.(stateBefore, turnId);
  if (reader.prompt && !userPrompt) debug('No recorded prompt. Falling back to shape matching.');

  const turnPreview = turnToTaggedMessages(scan, turnId, {
    userId: config.subject ?? "user",
    agentId: AGENT_NAME,
    ...(reader.prompt ? { prompts: stateBefore.prompts } : {}),
  });
  if (!turnPreview.some((t) => !t.compactionId)) {
    debug(`nothing to capture for ${turnId}`);
    return undefined;
  }

  let onlyMidTurnComps = false;
  const trustedBeforeOpen = hasTrustedFrontier(stateBefore, scan, transcriptPath);

  const recheckBeforeOpen = readStateDetail(config.dataDir, sessionId);
  if (!recheckBeforeOpen.ok || !stillCurrent(recheckBeforeOpen.state)) {
    debug("upload/privacy changed before verifying engine session; aborting capture");
    return undefined;
  }

  const alreadyCommitted = isAlreadyCommittedTurn(recheckBeforeOpen.state, scan, turnId, transcriptPath, turnPreview);
  const engineIdBefore = engineSessionIdFor(config.dataDir, sessionId);
  if (
    alreadyCommitted
    && recheckBeforeOpen.state.committedEngineSessionId
    && recheckBeforeOpen.state.committedEngineSessionId !== engineIdBefore
  ) {
    debug(`capture skipped for ${turnId}: already-committed turn belongs to pre-rotation session`);
    return undefined;
  }

  const info = await ensureSessionDetail(client, {
    hostSessionId: sessionId,
    dataDir: config.dataDir,
    cwd: cwd ?? process.cwd(),
    memory: config.memory,
    signal: captureSignal,
    debug,
  });
  if (alreadyCommitted && info.id !== engineIdBefore) {
    debug(`capture skipped for ${turnId}: already-committed turn will not be re-uploaded into 410-rotated session`);
    return undefined;
  }
  if (!trustedBeforeOpen && info.lastSeq > 0) {
    onlyMidTurnComps = true;
    mutateState(config.dataDir, sessionId, (cur) => {
      if (!cur.upload || (cur.privacyGen ?? 0) !== captureGen || (cur.connKey && cur.connKey !== connKey)) {
        return null;
      }
      const next = { ...cur, hasEngineTurns: true };
      delete next.pendingCompactions;
      return next;
    });
  }

  const afterDetail = readStateDetail(config.dataDir, sessionId);
  if (!afterDetail.ok || !stillCurrent(afterDetail.state)) {
    debug("upload/privacy changed while opening engine session; aborting capture");
    return undefined;
  }
  const stateAfter = afterDetail.state;
  const rotated = info.id !== sessionIdFor(sessionId);

  const eligibleComps = compactionsForTurn(scan, turnId, stateAfter, transcriptPath, {
    onlyMidTurn: onlyMidTurnComps,
  });
  const allowedCompIds = new Set(eligibleComps.map((c) => c.id));
  const tagged = turnToTaggedMessages(scan, turnId, {
    userId: config.subject ?? "user",
    agentId: AGENT_NAME,
    ...(reader.prompt ? { prompts: stateAfter.prompts } : {}),
    allowedCompactions: allowedCompIds,
    emptyCompactionSummary: Boolean(stateAfter.hadOffGap || rotated),
  });
  const hasTurnMsg = tagged.some((t) => !t.compactionId);
  if (!hasTurnMsg) {
    debug(`nothing to capture for ${turnId}`);
    return undefined;
  }

  const committed = await writeCapturedTurn(client, {
    config, hostSessionId: sessionId, cwd: cwd ?? process.cwd(),
    guard: { ok: true, state: stateBefore, privacyGen: captureGen, connKey },
    scan, turnId, transcriptPath, tagged, signal: captureSignal, debug, sessionOpened: true, stillCurrent,
  });
  if (committed > 0) {
    recordCapturedContext({
      dataDir: config.dataDir, sessionId, privacyGen: captureGen, connKey,
      scan, transcriptPath, turnId, complete: committed === tagged.length,
    });
  }
  debug(`stored ${committed} of ${tagged.length} messages for ${turnId}`);
  return committed;
}
