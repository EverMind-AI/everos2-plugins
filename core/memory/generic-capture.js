/** Commit normalized live turns from transcripts, native callbacks and matching prompt/reply events. */
import { deadline } from "#everos/memory-client";
import { ACTIVITY_DEADLINE_MS } from "../../ports/constants.js";
import { reportActivity } from "../project/activity.js";
import { createBatchCommitter, isAlreadyCommittedTurn } from "./progress.js";
import { writeTurn } from "./session.js";
import { engineSessionIdFor } from "#everos/session-store";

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

// A persisted callback may repeat the whole run, including earlier turns.
// Skip a prefix only when the saved file, entry position and ID all match.
// A partial turn is trimmed separately by pendingEntries.
function resumeTurns(turns, state, scan, path) {
  if (turns.length === 1 && !turns[0].duplicate) return turns;
  if (!scan?.fileId || state.committedFileId !== scan.fileId || state.committedTranscriptPath !== path) return turns;
  const anchor = state.committedMessageIds?.at(-1);
  if (!anchor) return turns;
  for (let i = 0; i < turns.length; i++) {
    const { turnId, tagged, messages } = turns[i];
    const entry = tagged?.find(t => t.entryIndex === state.lastCommittedEntryIndex && t.message.message_id === anchor);
    const tail = messages?.at(-1)?.message_id === anchor && scan.lastEntryIndex === state.lastCommittedEntryIndex;
    if (!entry && !tail) continue;
    const complete = state.lastCommittedTurnId === turnId && (tail || entry === tagged.at(-1));
    return turns.slice(complete ? i + 1 : i);
  }
  return turns;
}

export function writeCapturedTurn(client, options) {
  return writeCapturedTurns(client, options, [options]);
}

// One callback can contain several persisted turns. Checkpoint each turn
// separately, but report the project's activity only once for the callback.
export async function writeCapturedTurns(client, options, turns) {
  const { config, guard, hostSessionId, cwd, signal, debug, ending } = options;
  if (!guard || guard.ok === false) return 0;
  const dataDir = config?.dataDir ?? options.dataDir;
  const memory = config?.memory ?? options.memory;
  let committed = 0;
  let recorded = false;
  for (const { tagged, messages, turnId } of resumeTurns(turns, guard.state, options.scan, options.transcriptPath)) {
    const hasContent = tagged?.length ? tagged.some(row => !row.compactionId) : Boolean(messages?.length);
    const { written, complete } = await persistTurn(client, {
      ...options, dataDir, memory, tagged, messages, turnId,
      config: hasContent ? config : null,
    });
    committed += written;
    recorded ||= written > 0 && hasContent;
    // A later turn must never move the cursor past an unconfirmed batch.
    if (!complete) break;
  }
  if (recorded && config && !ending && memory !== "agent_memory" && !signal?.aborted) {
    const timeout = deadline(ACTIVITY_DEADLINE_MS);
    await reportActivity(client, {
      hostSessionId, dataDir, cwd, debug, guard, stillCurrent: options.stillCurrent,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }
  return committed;
}

/** In-memory hosts can only prove the end position after the entire turn succeeds. */
async function persistTurn(client, {
  guard, scan, turnId, transcriptPath, tagged, messages, ...options
}) {
  const { dataDir, hostSessionId: sessionId } = options;
  const { privacyGen, connKey, state } = guard;
  const alreadyCommitted = Boolean(tagged?.length)
    && isAlreadyCommittedTurn(state, scan, turnId, transcriptPath, tagged);
  const currentEngineId = engineSessionIdFor(dataDir, sessionId);
  if (
    alreadyCommitted
    && state.committedEngineSessionId
    && state.committedEngineSessionId !== currentEngineId
  ) {
    options.debug?.("writeCapturedTurn skipped: already-committed turn belongs to pre-rotation session");
    return { written: 0, complete: false };
  }
  let entries;
  if (tagged?.length) {
    entries = pendingEntries(tagged, state, scan, turnId, transcriptPath);
  } else {
    entries = (messages ?? []).map((message) => ({ message }));
    if (entries.length && scan?.fileId?.startsWith("mem:")) {
      entries.at(-1).entryIndex = scan.lastEntryIndex;
    }
  }
  let failure;
  const onPersistenceFailure = (stage) => { failure = stage; };
  let confirmed = 0;
  const save = createBatchCommitter({
    dataDir, sessionId, privacyGen, connKey, scan, transcriptPath, tagged: entries,
    capturedTurn: turnId, initialFileId: state.committedFileId, onPersistenceFailure,
  });
  const written = await writeTurn(client, {
    ...options,
    messages: entries.map((t) => t.message),
    expectedPrivacyGen: privacyGen,
    expectedConnKey: connKey,
    skipIfRotated: alreadyCommitted,
    onPersistenceFailure,
    onBatchCommitted(start, end) {
      if (!save(start, end)) return false;
      confirmed = end;
      return true;
    },
  });
  if (failure) throw new Error(`capture stopped: local state write failed at ${failure}`);
  return { written, complete: confirmed === entries.length };
}
