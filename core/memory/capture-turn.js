import { isConnected } from "#everos/configuration";
import { reportActivity } from "../project/activity.js";
import {
  compactionsForTurn,
  hasPendingSyncIntent,
  hasTrustedFrontier,
  isTurnAuthorizedForCapture,
} from "./compaction.js";
import { createBatchCommitter, isAlreadyCommittedTurn, recordCapturedContext } from "./progress.js";
import { createClient, deadline } from "#everos/memory-client";
import { ensureSessionDetail, writeTurn } from "./session.js";
import {
  connectionKey,
  engineSessionIdFor,
  ensureConnectionScope,
  mutateState,
  readStateDetail,
  sessionIdFor,
  updateState,
} from "#everos/session-store";
import { ACTIVITY_DEADLINE_MS, AGENT_NAME, CAPTURE_DEADLINE_MS } from "../../ports/constants.js";

// The host supplies the turn reader. Check recording before invoking it,
// after reading the transcript and again before committing each batch.
export async function captureTurn({ id: sessionId, transcript: transcriptPath, cwd, turn: requestedTurn },
  { config, debug }, reader) {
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

  if (!ensureConnectionScope(config.dataDir, sessionId, config).ok) return undefined;
  const connKey = connectionKey(config);

  const turnId = await reader.resolveTurn(transcriptPath);
  if (!turnId) return;
  const { readTurn, scanCompactions, turnToTaggedMessages } = reader;
  const turn = await readTurn(transcriptPath, turnId);
  if (turn.length === 0) {
    debug(`nothing to capture for ${turnId}`);
    return undefined;
  }

  const beforeDetail = readStateDetail(config.dataDir, sessionId);
  if (!beforeDetail.ok || !beforeDetail.state.upload) {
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

  const client = createClient(config);
  const captureSignal = deadline(CAPTURE_DEADLINE_MS);
  let onlyMidTurnComps = false;
  const trustedBeforeOpen = hasTrustedFrontier(stateBefore, scan, transcriptPath);

  const recheckBeforeOpen = readStateDetail(config.dataDir, sessionId);
  if (!recheckBeforeOpen.ok || !recheckBeforeOpen.state.upload || (recheckBeforeOpen.state.privacyGen ?? 0) !== captureGen) {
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
  const sessionOpened = true;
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
  if (!afterDetail.ok || !afterDetail.state.upload || (afterDetail.state.privacyGen ?? 0) !== captureGen) {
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

  const messages = tagged.map((t) => t.message);
  const progress = { dataDir: config.dataDir, sessionId, privacyGen: captureGen, connKey, scan, transcriptPath };
  let persistenceFailed = false;
  const onPersistenceFailure = () => { persistenceFailed = true; };

  const committed = await writeTurn(client, {
    hostSessionId: sessionId,
    dataDir: config.dataDir,
    cwd: cwd ?? process.cwd(),
    memory: config.memory,
    messages,
    signal: captureSignal,
    debug,
    expectedPrivacyGen: captureGen,
    expectedConnKey: connKey,
    skipIfRotated: alreadyCommitted,
    onBatchCommitted: createBatchCommitter({
      ...progress, tagged, capturedTurn: turnId, initialFileId: stateBefore.committedFileId, onPersistenceFailure,
    }),
    onPersistenceFailure,
    sessionOpened,
    config,
  });

  if (committed > 0 && !persistenceFailed) {
    recordCapturedContext({ ...progress, turnId, complete: committed === messages.length });
  }

  if (committed > 0 && config.memory !== "agent_memory") {
    const recheck = readStateDetail(config.dataDir, sessionId);
    if (recheck.ok && recheck.state.upload && (recheck.state.privacyGen ?? 0) === captureGen) {
      await reportActivity(client, {
        hostSessionId: sessionId,
        dataDir: config.dataDir,
        cwd: cwd ?? process.cwd(),
        prompt: userPrompt ?? messages.find((m) => m.role === "user")?.content,
        signal: deadline(ACTIVITY_DEADLINE_MS),
        debug,
      });
    }
  }
  debug(`stored ${committed} of ${messages.length} messages for ${turnId}`);
  return committed;
}
