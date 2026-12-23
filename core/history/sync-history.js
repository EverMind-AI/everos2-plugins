import { originalSessionPage } from "#everos/memory-client";
import { sessionEvent } from "#everos/host-input";
import { createHash } from "node:crypto";
import { parseCommand } from "../tools/command-input.js";
import {
  frontierIndex,
  hasTrustedFrontier,
  syncCompactionPolicy,
} from "../memory/compaction.js";
import { AGENT_NAME, COMMAND_PREFIX, STATE_COMMAND_LOCK_TIMEOUT_MS } from "../../ports/constants.js";
import { createBatchCommitter } from "../memory/progress.js";
import { addMessages, ensureSessionDetail, openPersonalReplay } from "../memory/session.js";
import { sessionBinding } from "../memory/session-policy.js";
import { connectionKey, mutateState, readStateDetail, sessionIdFor } from "#everos/session-store";
import * as localTranscript from "../../ports/transcript.js";

function pythonJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(", ")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}: ${pythonJson(value[k])}`).join(", ")}}`;
}

/** Match the engine's deterministic ``gen_msg_<md5>`` fallback for ID-less messages. */
export function ensureMessageId(message) {
  if (typeof message?.message_id === "string" && message.message_id) return message;
  const canonical = pythonJson({
    attachments: (message.attachments ?? []).map((a) => ({
      content_type: a.content_type,
      data_base64: a.data_base64,
      name: a.name,
    })),
    content: message.content ?? "",
    role: message.role,
    sender_id: message.sender_id,
    sender_name: message.sender_name ?? null,
    timestamp: message.timestamp,
    tool_call_id: message.tool_call_id ?? null,
    tool_calls: (message.tool_calls ?? []).map((tc) => ({
      function: { arguments: tc.function.arguments, name: tc.function.name },
      id: tc.id,
      type: tc.type ?? "function",
    })),
  });
  const message_id = "gen_msg_" + createHash("md5").update(canonical, "utf8").digest("hex");
  return { ...message, message_id };
}

// A transcript can outlive a connection. Never replay an old segment or
// an unassignable compaction to the newly selected identity.
function sameIdentityConn(previous, current) {
  return Boolean(previous) && (previous === current || sessionBinding({ connKey: previous }, current) === "rotate");
}

export function forCurrentConnection(rows, state, key) {
  const auth = state.turnAuth ?? {};
  if (state.connKey && !sameIdentityConn(state.connKey, key)) return [];
  const mixed = Object.keys(state.savedConnections ?? {}).length ||
    Object.values(auth).some(turn => turn.connKey && !sameIdentityConn(turn.connKey, key));
  if (!mixed && !state.protectHistory) return rows;
  let start = rows.length;
  while (start > 0) {
    const row = rows[start - 1];
    const turn = row.turnId && auth[row.turnId];
    if (row.compactionId || !turn || turn.denied || !sameIdentityConn(turn.connKey, key)) break;
    start--;
  }
  return rows.slice(start);
}

/** Replay a single transcript snapshot after its destination and upload switch are authorized. */
export async function syncHistory(client, hostSessionId, input, {
  config, debug, snapshot, onSynced, onRemoteCommit, onRemoteUncertain, messageIds, onPrepared,
  sourceHost = AGENT_NAME, transcript = localTranscript, commandPrefix = COMMAND_PREFIX, sessionControls,
  retainedPersonalId, allowDeferredUpload = false,
}, signal, syncGen, engineLastSeq) {
  const { scanCompactions, scanToTaggedMessages, transcriptFloor } = transcript;
  const SYNC_COMMAND = commandPrefix + "sync";
  const connKey = connectionKey(config);
  const syncStateActive = (cur) => (
    (cur.upload || allowDeferredUpload)
    && (cur.privacyGen ?? 0) === syncGen
    && (!cur.connKey || cur.connKey === connKey)
    && !cur.targetPaused
  );
  const state = readStateDetail(config.dataDir, hostSessionId).state;
  const expectedSessionId = state.engineSessionId ?? sessionIdFor(hostSessionId);
  const event = sessionEvent(input);
  const transcriptPath = event.transcript ?? state.transcriptPath;
  const userId = config.subject ?? "user";

  // Parse transcript ONCE so emptiness check, compaction policy, message
  // conversion, and frontier updates all operate on the exact same snapshot.
  const scan = snapshot ?? await scanCompactions(transcriptPath);
  const rows = scanToTaggedMessages(scan, {
    userId,
    agentId: sourceHost,
    prompts: state.prompts,
    includeCompactions: "all",
    emptyCompactionSummary: false,
  }).filter((t) => t.message.role !== "user" || parseCommand(t.message.content, { sessionControls }) === null);

  const allTagged = forCurrentConnection(rows, state, connKey);
  if (rows.length && !allTagged.length) {
    return "EverOS: no messages verified for this connection. Continue in a new session. Earlier messages were not sent.";
  }

  const finishEmptySync = async () => {
    const floor = !messageIds && transcriptFloor ? await transcriptFloor(transcriptPath) : null;
    if (!floor && !allowDeferredUpload) {
      onSynced?.(0);
      return "EverOS: upload is on for this session; no local messages to sync yet.";
    }
    let abortedBySwitch = false;
    const saved = mutateState(
      config.dataDir,
      hostSessionId,
      (cur) => {
        if (!syncStateActive(cur)) {
          abortedBySwitch = true;
          return null;
        }
        return {
          ...cur,
          ...(allowDeferredUpload ? { upload: true } : {}),
          ...(floor ? { privacyFloor: { ...floor, privacyGen: syncGen } } : {}),
        };
      },
      { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS },
    );
    if (abortedBySwitch) {
      return "EverOS: sync cancelled because upload state changed.";
    }
    if (!saved.ok) {
      return `EverOS: could not save local session state during sync. Please retry ${SYNC_COMMAND}.`;
    }
    onSynced?.(0);
    return "EverOS: upload is on for this session; no local messages to sync yet.";
  };

  if (!allTagged.length) {
    return finishEmptySync();
  }

  let confirmedPersonal = false;
  if (engineLastSeq === null) {
    const preOpen = readStateDetail(config.dataDir, hostSessionId);
    if (!preOpen.ok || !syncStateActive(preOpen.state)) {
      return "EverOS: sync stopped before opening session because upload state changed.";
    }
    if (retainedPersonalId) {
      if (preOpen.state.destination !== "personal" || preOpen.state.engineSessionId !== retainedPersonalId) {
        throw new Error("Session changed before retrying the personal import.");
      }
      engineLastSeq = await openPersonalReplay(client, retainedPersonalId, sourceHost, config.memory, signal, debug);
      confirmedPersonal = true;
    } else {
      const info = await ensureSessionDetail(client, {
        replayingHistory: true, sourceHost,
        hostSessionId, dataDir: config.dataDir, cwd: event.cwd ?? process.cwd(), memory: config.memory, signal, debug,
        allowDeferredUpload, expectedPrivacyGen: syncGen,
      });
      engineLastSeq = info.lastSeq;
    }
  }

  if (scan.verifyFirstId && engineLastSeq > 0) {
    // A different first ID means that this source was previously recorded
    // under live IDs that cannot be matched to the offline transcript.
    const first = await originalSessionPage(config, expectedSessionId, 1, signal, () => {
      const current = readStateDetail(config.dataDir, hostSessionId);
      if (!current.ok || !syncStateActive(current.state) ||
          current.state.connKey !== connKey) throw new Error("Session changed during import.");
    });
    if (first?.sessionId !== expectedSessionId || first.turns?.[0]?.message_id !== allTagged[0].message.message_id) {
      throw new Error("Session already has a different live or imported history.");
    }
  }

  const allowedCompactions = syncCompactionPolicy(scan, state, {
    engineLastSeq: engineLastSeq ?? 0,
    transcriptPath,
  });
  // A durable import freezes the already-previewed set. New live messages
  // must not silently join that selection when its original file grows.
  const selected = messageIds ? new Set(messageIds) : null;
  const tagged = selected
    ? allTagged
      .map((t) => ({ ...t, message: ensureMessageId(t.message) }))
      .filter((t) => selected.has(t.message.message_id))
    : allTagged.filter((t) => !t.compactionId || allowedCompactions.has(t.compactionId));
  if (selected && tagged.length !== selected.size) throw new Error("The confirmed history is no longer available; preview this session again.");
  await onPrepared?.(tagged.map(t => t.message));
  if (!tagged.length) {
    return finishEmptySync();
  }

  // Write-ahead sync intent BEFORE sending batch 1: if batch 1 commits
  // remotely and local post-batch persistence then fails (e.g. lock timeout),
  // retrying /sync recovers the planned compaction policy instead of dropping
  // batch-2 compactions behind an unknown frontier.
  const prevIntentMatches = Boolean(
    state.syncIntent && (
      (state.syncIntent.fileId && scan.fileId && state.syncIntent.fileId === scan.fileId)
      || (!state.syncIntent.fileId && state.syncIntent.transcriptPath && state.syncIntent.transcriptPath === transcriptPath)
    ),
  );
  const plannedCompactions = selected
    ? new Set(tagged.map(t => t.compactionId).filter(Boolean))
    : allowedCompactions;
  const syncIntent = prevIntentMatches
    ? {
      ...state.syncIntent,
      ...(Number.isInteger(syncGen) && syncGen >= 0 ? { ownerPrivacyGen: syncGen } : {}),
    }
    : {
      engineLastSeqAtStart: engineLastSeq ?? 0,
      ...(scan.fileId ? { fileId: scan.fileId } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(plannedCompactions.size > 0 ? { plannedCompactions: [...plannedCompactions] } : {}),
      ...(hasTrustedFrontier(state, scan, transcriptPath)
        ? { frontierBefore: frontierIndex(scan, state, transcriptPath) }
        : {}),
      ...(Number.isInteger(syncGen) && syncGen >= 0 ? { createdBySyncGen: syncGen, ownerPrivacyGen: syncGen } : {}),
    };
  let walAborted = false;
  const walSave = mutateState(
    config.dataDir,
    hostSessionId,
    (cur) => {
      if (!syncStateActive(cur)) {
        walAborted = true;
        return null;
      }
      if (retainedPersonalId && (cur.engineSessionId !== retainedPersonalId || cur.destination !== "personal")) {
        walAborted = true;
        return null;
      }
      // For a new retained session the probe was missing. Only the verified
      // open above can confirm personal membership before the first write.
      const confirmed = confirmedPersonal && !cur.personalConfirmed;
      return { ...cur, syncIntent, ...(confirmed && { personalConfirmed: true }) };
    },
    { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS },
  );
  if (walAborted) {
    return "EverOS: sync cancelled because upload state changed before sending messages.";
  }
  if (!walSave.ok) {
    return `EverOS: could not save local session state before sync. Please retry ${SYNC_COMMAND}.`;
  }

  let persistenceFailed = false;
  const onPersistenceFailure = () => { persistenceFailed = true; };
  const onBatchCommitted = createBatchCommitter({
    dataDir: config.dataDir, sessionId: hostSessionId, privacyGen: syncGen, connKey,
    scan, transcriptPath, tagged, sync: true, freshEngine: engineLastSeq === 0, onPersistenceFailure,
    allowDeferredUpload,
  });

  const messages = tagged.map((t) => t.message);
  const committed = await addMessages(client, {
    hostSessionId,
    dataDir: config.dataDir,
    messages,
    signal,
    debug,
    replayingHistory: true,
    allowDeferredUpload,
    expectedSessionId,
    expectedPrivacyGen: syncGen,
    expectedConnKey: connKey,
    onRemoteCommit,
    onRemoteUncertain,
    onBatchCommitted,
    onPersistenceFailure,
  });

  if (persistenceFailed) {
    return `EverOS: synced ${committed} of ${messages.length} messages, but could not save local session state. Please retry ${SYNC_COMMAND}.`;
  }

  const fullSync = committed === messages.length;
  const syncedTurns = fullSync
    ? [...new Set(tagged.map((t) => t.turnId).filter(Boolean))]
    : [];

  if (fullSync) {
    let abortedBySwitch = false;
    const finalSave = mutateState(
      config.dataDir,
      hostSessionId,
      (cur) => {
        if (!syncStateActive(cur)) {
          abortedBySwitch = true;
          return null;
        }
        const next = { ...cur, ...(allowDeferredUpload ? { upload: true } : {}) };
        if (!selected) {
          if (!next.protectHistory) delete next.hadOffGap;
          delete next.pendingCompactions;
        }
        // Only clear syncIntent once every planned compaction still present
        // in `scan` is confirmed committed in `engineCompactions`.
        const scanCompIds = new Set(scan.compactions.map((c) => c.id));
        const engineSet = new Set(next.engineCompactions ?? []);
        const missingPlanned = (next.syncIntent?.plannedCompactions ?? [])
          .filter((cid) => scanCompIds.has(cid) && !engineSet.has(cid));
        if (missingPlanned.length === 0) delete next.syncIntent;
        const endIndex = selected
          ? tagged.reduce((last, t) => Number.isInteger(t.entryIndex) ? Math.max(last, t.entryIndex) : last, -1)
          : scan.lastEntryIndex;
        const floor = next.privacyFloor;
        const laterFloor = selected && floor?.privacyGen === syncGen && floor.path === transcriptPath &&
          (!scan.fileId || floor.fileId === scan.fileId) && floor.entryIndex > endIndex;
        if (transcriptPath && endIndex >= 0 && !laterFloor) {
          next.privacyFloor = {
            path: transcriptPath,
            entryIndex: endIndex,
            privacyGen: syncGen,
            ...(Number.isFinite(scan.ino) ? { ino: scan.ino } : {}),
            ...(scan.fileId ? { fileId: scan.fileId } : {}),
          };
        }
        if (syncedTurns.length > 0) {
          next.allowedTurns = selected && (!next.allowedTurnsPath || next.allowedTurnsPath === transcriptPath)
            ? [...new Set([...(next.allowedTurns ?? []), ...syncedTurns])]
            : syncedTurns;
          if (transcriptPath) next.allowedTurnsPath = transcriptPath;
        }
        return next;
      },
      { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS },
    );
    if (abortedBySwitch) {
      return `EverOS: sync was interrupted by a newer upload switch after ${committed} of ${messages.length} messages.`;
    }
    if (!finalSave.ok) {
      return `EverOS: synced ${committed} of ${messages.length} messages, but could not save final local session state. Please retry ${SYNC_COMMAND}.`;
    }
  } else {
    const latest = readStateDetail(config.dataDir, hostSessionId);
    if (latest.ok && !syncStateActive(latest.state)) {
      return `EverOS: sync stopped after ${committed} of ${messages.length} messages because upload state changed.`;
    }
  }

  if (fullSync) onSynced?.(committed);
  const after = readStateDetail(config.dataDir, hostSessionId).state;
  const project = after.boundProject ?? after.project;
  const where = project ? `project ${project.name}` : "your personal memory";
  const uploadNote = after.upload
    ? "Upload is on for subsequent messages."
    : "Upload remains off for subsequent messages.";
  const retry = committed < messages.length ? ` Run ${SYNC_COMMAND} again to retry the remaining messages.` : "";
  return `EverOS: synced ${committed} of ${messages.length} local messages to ${where}; repeats are deduplicated. ${uploadNote}${retry}`;
}
