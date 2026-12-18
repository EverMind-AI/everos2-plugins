#!/usr/bin/env node
import fs from "node:fs/promises";
import { runHook } from "./lib/hook-io.js";
import { isConnected } from "./lib/config.js";
import { reportActivity } from "./lib/activity.js";
import {
  compactionsForTurn,
  hasPendingSyncIntent,
  hasTrustedFrontier,
  isTurnAuthorizedForCapture,
} from "./lib/compaction.js";
import { createBatchCommitter, isAlreadyCommittedTurn, recordCapturedContext } from "./lib/progress.js";
import { createClient, deadline } from "./lib/everos.js";
import { ensureSessionDetail, writeTurn } from "./lib/session.js";
import {
  connectionKey,
  engineSessionIdFor,
  ensureConnectionScope,
  mutateState,
  readStateDetail,
  sessionIdFor,
  updateState,
} from "./lib/state.js";
import {
  lastTurnId,
  parseTranscript,
  readTurn,
  scanCompactions,
  turnToTaggedMessages,
} from "./lib/transcript.js";
import { ACTIVITY_DEADLINE_MS, AGENT_NAME, CAPTURE_DEADLINE_MS } from "./lib/constants.js";

async function readFileOrEmpty(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

runHook("Stop", async (input, ctx) => {
  const { config, debug } = ctx;
  const sessionId = input.session_id;
  const transcriptPath = input.transcript_path;
  const initDetail = sessionId ? readStateDetail(config.dataDir, sessionId) : { ok: true, state: { upload: true } };
  if (!initDetail.ok) {
    debug("session state is unreadable; skipping capture for safety");
    return undefined;
  }
  if (sessionId && transcriptPath) updateState(config.dataDir, sessionId, { transcriptPath });
  if (sessionId && !initDetail.state.upload) {
    const turn = input.prompt_id ?? input.turn_id;
    if (initDetail.state.requestedRead) {
      mutateState(config.dataDir, sessionId, cur => !turn || turn === cur.requestedRead
        ? { ...cur, requestedRead: undefined } : null);
    }
    debug("upload is off for this session; the turn is not sent");
    return undefined;
  }
  if (!isConnected(config)) return undefined;
  if (!sessionId || !transcriptPath) {
    debug(`missing stdin fields: session_id=${sessionId} transcript_path=${transcriptPath}`);
    return undefined;
  }

  ensureConnectionScope(config.dataDir, sessionId, config);
  const connKey = connectionKey(config);

  let turnId = input.turn_id;
  if (!turnId) {
    turnId = lastTurnId(parseTranscript(await readFileOrEmpty(transcriptPath)));
    debug(`no turn_id on stdin; falling back to the last turn (${turnId})`);
    if (!turnId) return undefined;
  }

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
    debug(`aborting unauthorized or stale Stop for ${turnId}`);
    return undefined;
  }

  if (hasPendingSyncIntent(stateBefore, scan, transcriptPath)) {
    debug(`deferring Stop for ${turnId}: interrupted /sync still pending recovery`);
    return undefined;
  }

  const userPrompt = stateBefore.prompts[turnId];
  if (!userPrompt) debug(`no recorded prompt for ${turnId}; falling back to shape matching`);

  const turnPreview = turnToTaggedMessages(scan, turnId, {
    userId: config.subject ?? "user",
    agentId: AGENT_NAME,
    prompts: stateBefore.prompts,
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
    cwd: input.cwd ?? process.cwd(),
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
    prompts: stateAfter.prompts,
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
    cwd: input.cwd ?? process.cwd(),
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
        cwd: input.cwd ?? process.cwd(),
        prompt: userPrompt ?? messages.find((m) => m.role === "user")?.content,
        signal: deadline(ACTIVITY_DEADLINE_MS),
        debug,
      });
    }
  }
  debug(`stored ${committed} of ${messages.length} messages for ${turnId}`);
  return config.verbose && committed ? { systemMessage: `EverOS: saved ${committed} messages` } : undefined;
});
