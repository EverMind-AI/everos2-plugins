/** Persist the exact snapshot captured by a generic host, even if a later event arrives during HTTP. */
import { createBatchCommitter } from "./progress.js";
import { writeTurn } from "./session.js";
import { engineSessionIdFor } from "./state.js";

function pendingEntries(tagged, state, scan, turnId, transcriptPath) {
  // Retry a partial turn only when the file, position AND stable message ID
  // agree. A position alone cannot identify a restored or rewritten log.
  if (!scan?.fileId || scan.fileId !== state.committedFileId ||
      state.committedTranscriptPath !== transcriptPath || state.lastCommittedTurnId === turnId) return tagged;
  const anchor = state.committedMessageIds?.at(-1);
  if (!anchor) return tagged;
  const index = tagged.findLastIndex((t) =>
    t.entryIndex === state.lastCommittedEntryIndex && t.message.message_id === anchor
  );
  return index >= 0 && index < tagged.length - 1 ? tagged.slice(index + 1) : tagged;
}

function isAlreadyCommittedTurn(state, scan, turnId, transcriptPath) {
  if (!turnId || !scan?.fileId || scan.fileId !== state.committedFileId) return false;
  if (state.committedTranscriptPath !== transcriptPath) return false;
  if (state.lastCommittedTurnId !== turnId) return false;
  const endIdx = scan.turnEnd?.get(turnId);
  return Number.isInteger(endIdx) && Number.isInteger(state.lastCommittedEntryIndex)
    && endIdx <= state.lastCommittedEntryIndex;
}

/** In-memory hosts can only prove the end position after the entire turn succeeds. */
export async function writeCapturedTurn(client, {
  guard, scan, turnId, transcriptPath, tagged, messages, ...options
}) {
  const { dataDir, hostSessionId: sessionId } = options;
  const { privacyGen, connKey, state } = guard;
  const alreadyCommitted = Boolean(tagged?.length) && isAlreadyCommittedTurn(state, scan, turnId, transcriptPath);
  const currentEngineId = engineSessionIdFor(dataDir, sessionId);
  if (
    alreadyCommitted
    && state.committedEngineSessionId
    && state.committedEngineSessionId !== currentEngineId
  ) {
    options.debug?.("writeCapturedTurn skipped: already-committed turn belongs to pre-rotation session");
    return 0;
  }
  let entries;
  if (tagged?.length) {
    entries = pendingEntries(tagged, state, scan, turnId, transcriptPath);
  } else {
    entries = messages.map((message) => ({ message }));
    if (entries.length && scan?.fileId?.startsWith("mem:")) {
      entries.at(-1).entryIndex = scan.lastEntryIndex;
    }
  }
  let failure;
  const onPersistenceFailure = (stage) => { failure = stage; };
  const written = await writeTurn(client, {
    ...options,
    messages: entries.map((t) => t.message),
    expectedPrivacyGen: privacyGen,
    expectedConnKey: connKey,
    skipIfRotated: alreadyCommitted,
    onPersistenceFailure,
    onBatchCommitted: createBatchCommitter({
      dataDir, sessionId, privacyGen, connKey, scan, transcriptPath, tagged: entries,
      capturedTurn: turnId, initialFileId: state.committedFileId, onPersistenceFailure,
    }),
  });
  if (failure) throw new Error(`capture stopped: local state write failed at ${failure}`);
  return written;
}
