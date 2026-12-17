/** Offline history upload adapter for Hermes (whose live plugin is Python). */
import { createHash } from "node:crypto";
import { parseCommand } from "../../claude-code/hooks/scripts/lib/command-input.js";
import { frontierIndex, hasTrustedFrontier, syncCompactionPolicy } from "../../claude-code/hooks/scripts/lib/compaction.js";
import { STATE_COMMAND_LOCK_TIMEOUT_MS } from "../../claude-code/hooks/scripts/lib/constants.js";
import { createBatchCommitter } from "../../claude-code/hooks/scripts/lib/progress.js";
import { addMessages, seal as sharedSeal } from "../../claude-code/hooks/scripts/lib/session.js";
import {
  applyConnectionScope,
  connectionKey,
  engineSessionIdFor,
  mutateState,
  readState,
  readStateDetail,
  sessionIdFor,
} from "../../claude-code/hooks/scripts/lib/state.js";
import { ensureMessageId } from "../../claude-code/hooks/scripts/lib/sync-history.js";
import { scanToTaggedMessages as genericScanToTagged } from "../../cursor/hooks/scripts/lib/generic-transcript.js";
import { truncateMiddle } from "../../cursor/hooks/scripts/lib/generic-turn.js";

const AGENT_NAME = "hermes";
const HERMES_MAX_CONTENT_CHARS = 250_000;

function hermesStableId(prefix, seed) {
  const digest = createHash("sha256").update(`${prefix}:${seed}`, "utf8").digest("hex").slice(0, 32);
  return `${prefix}_${digest}`;
}

function hermesContentFingerprint(role, content, calls) {
  const h = createHash("sha256");
  h.update(role, "utf8");
  h.update("\x00", "utf8");
  h.update(content, "utf8");
  if (Array.isArray(calls)) {
    for (const c of calls) {
      h.update("\x01", "utf8");
      h.update(String(c?.id ?? ""), "utf8");
      h.update(":", "utf8");
      h.update(String(c?.function?.name ?? ""), "utf8");
    }
  }
  return h.digest("hex").slice(0, 24);
}

/**
 * Recompute Hermes message IDs using the exact formula in
 * `clients/plugins/hermes/__init__.py:_map_turn_messages` so offline imports
 * deduplicate cleanly against live uploads and never resurrect purged messages.
 */
export const hermesTranscript = {
  scanToTaggedMessages(scan, opts = {}) {
    const tagged = genericScanToTagged(scan, { agentId: AGENT_NAME, ...opts });
    const hostIds = scan?.hermesHostIds;
    if (!hostIds || typeof hostIds !== "object") return tagged;
    const engineSessionId = opts.engineSessionId || sessionIdFor(scan.hostSessionId ?? "");
    const aliases = opts.hermesAliases && typeof opts.hermesAliases === "object" ? opts.hermesAliases : null;
    const applyAlias = mid => (aliases && typeof aliases[mid] === "string" && aliases[mid] ? aliases[mid] : mid);
    return tagged.map((entry) => {
      const msg = entry.message;
      const hostId = hostIds[msg.message_id];
      if (!hostId) return entry;
      const identity = `${engineSessionId}:host:${hostId}`;
      if (msg.role === "user") {
        const content = truncateMiddle(msg.content, HERMES_MAX_CONTENT_CHARS);
        const fp = hermesContentFingerprint("user", content);
        return { ...entry, message: { ...msg, content, message_id: applyAlias(hermesStableId("u", `${identity}:${fp}`)) } };
      }
      if (msg.role === "assistant") {
        const content = truncateMiddle(msg.content, HERMES_MAX_CONTENT_CHARS);
        const fp = hermesContentFingerprint("assistant", content, msg.tool_calls);
        return { ...entry, message: { ...msg, content, message_id: applyAlias(hermesStableId("a", `${identity}:${fp}`)) } };
      }
      if (msg.role === "tool") {
        const callIdStr = String(msg.tool_call_id ?? "").slice(0, 256);
        return { ...entry, message: { ...msg, message_id: applyAlias(hermesStableId("t", `${identity}:${callIdStr}`)) } };
      }
      return entry;
    });
  },
};

export async function lockPersonal(client, hostSessionId, config, signal, expectedGen) {
  const key = connectionKey(config);
  const state = applyConnectionScope(readState(config.dataDir, hostSessionId), key).state;
  const id = config.engineSessionId ?? state.engineSessionId ?? sessionIdFor(hostSessionId);
  let existing = null;
  try {
    const found = await client.getSession(id, signal);
    if (found?.project_id === undefined) throw new Error("the engine did not confirm this session's destination");
    existing = found;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (existing && existing.project_id !== null) {
    return `EverOS: this session is already bound to project ${existing.project_id} and cannot switch in place.`;
  }
  const saved = mutateState(config.dataDir, hostSessionId, (cur) => {
    if (!cur.upload || (expectedGen !== undefined && (cur.privacyGen ?? 0) !== expectedGen)) return null;
    const scoped = applyConnectionScope(cur, key).state;
    return {
      ...scoped,
      destination: "personal",
      boundProject: undefined,
      project: null,
      engineSessionId: id,
      personalConfirmed: true,
      privacyGen: (cur.privacyGen ?? 0) + 1,
      connKey: key,
    };
  }, { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS });
  if (!saved.ok || !saved.written) return "EverOS: could not bind this session to personal memory.";
  return null;
}

export async function syncHistory(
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
  const allTagged = hermesTranscript.scanToTaggedMessages(scan, {
    userId,
    agentId: AGENT_NAME,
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
    const baseBody = { id: engineSessionId, project_id: null, agent: { name: AGENT_NAME } };
    const mode = config.memory === "agent_memory" ? "work" : undefined;
    let opened;
    try {
      opened = await client.openSession(mode ? { ...baseBody, mode } : baseBody, signal);
    } catch (error) {
      if (error?.status !== 409 || !mode) throw error;
      opened = await client.openSession(baseBody, signal);
    }
    if (opened?.project_id !== null) throw new Error("the engine did not confirm a personal destination");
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

export const seal = sharedSeal;
