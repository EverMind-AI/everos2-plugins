/** Upload a validated offline snapshot with the source assistant identity. */
import { parseCommand } from "../../claude-code/hooks/scripts/lib/command-input.js";
import { frontierIndex, hasTrustedFrontier, syncCompactionPolicy } from "../../claude-code/hooks/scripts/lib/compaction.js";
import { STATE_COMMAND_LOCK_TIMEOUT_MS } from "../../claude-code/hooks/scripts/lib/constants.js";
import { createBatchCommitter } from "../../claude-code/hooks/scripts/lib/progress.js";
import { addMessages } from "../../claude-code/hooks/scripts/lib/session.js";
import {
  connectionKey,
  engineSessionIdFor,
  mutateState,
  readStateDetail,
} from "../../claude-code/hooks/scripts/lib/state.js";
import { ensureMessageId } from "../../claude-code/hooks/scripts/lib/sync-history.js";

export async function syncSnapshot(
  agentId, transcript,
  client,
  hostSessionId,
  input,
  { config, debug, snapshot, onSynced, messageIds, onPrepared, hermesAliases },
  signal,
  syncGen,
  engineLastSeq,
) {
  const connKey = connectionKey(config);
  const state = readStateDetail(config.dataDir, hostSessionId).state;
  const transcriptPath = input.transcript_path ?? state.transcriptPath;
  const userId = config.subject ?? "user";
  const engineSessionId = engineSessionIdFor(config.dataDir, hostSessionId);
  const scan = snapshot;
  const allTagged = transcript.scanToTaggedMessages(scan, {
    userId,
    agentId,
    engineSessionId,
    hermesAliases,
    prompts: state.prompts,
    includeCompactions: "all",
    emptyCompactionSummary: false,
  }).filter((t) => t.message.role !== "user" || parseCommand(t.message.content) === null);

  if (!allTagged.length) {
    onSynced?.(0);
    return "EverOS: upload is on for this session; no local messages to sync yet.";
  }

  if (engineLastSeq === null) {
    const preOpen = readStateDetail(config.dataDir, hostSessionId);
    if (!preOpen.ok || !preOpen.state.upload || (preOpen.state.privacyGen ?? 0) !== syncGen) {
      return "EverOS: sync stopped before opening session because upload state changed.";
    }
    const baseBody = { id: engineSessionId, project_id: null, agent: { name: agentId } };
    const mode = config.memory === "agent_memory" ? "work" : undefined;
    let opened;
    try {
      opened = await client.openSession(mode ? { ...baseBody, mode } : baseBody, signal);
    } catch (error) {
      if (error?.status !== 409 || !mode) throw error;
      opened = await client.openSession(baseBody, signal);
    }
    if (opened?.project_id !== null) throw new Error("the engine did not confirm a personal destination");
    if (opened.id !== engineSessionId) throw new Error("Session identity changed.");
    if (!preOpen.state.personalConfirmed) {
      const verified = mutateState(config.dataDir, hostSessionId, cur => {
        if (!cur.upload || cur.destination !== "personal" || cur.connKey !== connKey ||
            (cur.privacyGen ?? 0) !== syncGen) return null;
        return { ...cur, personalConfirmed: true };
      });
      if (!verified.ok || !verified.written) throw new Error("Session settings changed before sync.");
    }
    engineLastSeq = opened.last_seq ?? 0;
  }

  const allowedCompactions = syncCompactionPolicy(scan, state, {
    engineLastSeq: engineLastSeq ?? 0,
    transcriptPath,
  });
  const selected = messageIds ? new Set(messageIds) : null;
  const tagged = selected
    ? allTagged
      .map((t) => ({ ...t, message: ensureMessageId(t.message) }))
      .filter((t) => selected.has(t.message.message_id))
    : allTagged.filter((t) => !t.compactionId || allowedCompactions.has(t.compactionId));
  if (selected && tagged.length !== selected.size) {
    throw new Error("The confirmed history is no longer available; preview this session again.");
  }
  await onPrepared?.(tagged.map((t) => t.message));
  if (!tagged.length) {
    onSynced?.(0);
    return "EverOS: upload is on for this session; no local messages to sync yet.";
  }

  const plannedCompactions = selected
    ? new Set(tagged.map((t) => t.compactionId).filter(Boolean))
    : allowedCompactions;
  const syncIntent = {
    engineLastSeqAtStart: engineLastSeq ?? 0,
    ...(scan.fileId ? { fileId: scan.fileId } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    ...(plannedCompactions.size > 0 ? { plannedCompactions: [...plannedCompactions] } : {}),
    ...(hasTrustedFrontier(state, scan, transcriptPath)
      ? { frontierBefore: frontierIndex(scan, state, transcriptPath) }
      : {}),
  };
  let walAborted = false;
  const walSave = mutateState(config.dataDir, hostSessionId, (cur) => {
    if (!cur.upload || (cur.privacyGen ?? 0) !== syncGen || (cur.connKey && cur.connKey !== connKey)) {
      walAborted = true;
      return null;
    }
    return { ...cur, syncIntent };
  }, { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS });
  if (walAborted || !walSave.ok) {
    return "EverOS: sync cancelled because session state changed before sending messages.";
  }

  let persistenceFailed = false;
  const onPersistenceFailure = () => { persistenceFailed = true; };
  const onBatchCommitted = createBatchCommitter({
    dataDir: config.dataDir, sessionId: hostSessionId, privacyGen: syncGen, connKey,
    scan, transcriptPath, tagged, sync: true, freshEngine: engineLastSeq === 0, onPersistenceFailure,
  });

  const messages = tagged.map((t) => t.message);
  const committed = await addMessages(client, {
    hostSessionId, dataDir: config.dataDir, messages, signal, debug,
    expectedPrivacyGen: syncGen, expectedConnKey: connKey, onBatchCommitted, onPersistenceFailure,
  });
  if (persistenceFailed) {
    return `EverOS: synced ${committed} of ${messages.length} messages, but could not save local session state.`;
  }

  const fullSync = committed === messages.length;
  if (fullSync) {
    const syncedTurns = [...new Set(tagged.map((t) => t.turnId).filter(Boolean))];
    const finalSave = mutateState(config.dataDir, hostSessionId, (cur) => {
      if (!cur.upload || (cur.privacyGen ?? 0) !== syncGen || (cur.connKey && cur.connKey !== connKey)) return null;
      const next = { ...cur };
      if (!selected) {
        delete next.hadOffGap;
        delete next.pendingCompactions;
      }
      delete next.syncIntent;
      const endIndex = selected
        ? tagged.reduce((last, t) => (Number.isInteger(t.entryIndex) ? Math.max(last, t.entryIndex) : last), -1)
        : scan.lastEntryIndex;
      if (transcriptPath && endIndex >= 0) {
        next.privacyFloor = {
          path: transcriptPath,
          entryIndex: endIndex,
          privacyGen: syncGen,
          ...(scan.fileId ? { fileId: scan.fileId } : {}),
        };
      }
      if (syncedTurns.length > 0) {
        next.allowedTurns = [...new Set([...(next.allowedTurns ?? []), ...syncedTurns])];
        if (transcriptPath) next.allowedTurnsPath = transcriptPath;
      }
      return next;
    }, { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS });
    if (!finalSave.ok) return `EverOS: synced ${committed} of ${messages.length} messages, but could not save final local session state.`;
    onSynced?.(committed);
  }
  return `EverOS: synced ${committed} of ${messages.length} local messages; repeats are deduplicated.`;
}
