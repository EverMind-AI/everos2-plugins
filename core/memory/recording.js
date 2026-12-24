// Entry point for live recording. Host callbacks supply content, never a
// client, permission, destination or checkpoint. History has its own consent.
import { recordingDenied } from "#everos/errors";
import { isConnected } from "#everos/configuration";
import { assistantScope, createClient, deadline } from "#everos/memory-client";
import { connectionKey, ensureConnectionScope, readStateDetail, recordTurnAuth } from "#everos/session-store";
import { CAPTURE_DEADLINE_MS, FLUSH_DISPATCH_MS } from "../../ports/constants.js";
import { recordingBlock, validScope, verifiedProjects } from "../connection/connection-policy.js";
import { endActivity } from "../project/activity.js";
import { prepareCaptureGuard, observeHostCompaction, authorizeDiskTurn, selectTurnCompactions } from "./capture-policy.js";
import { isTurnAuthorizedForCapture } from "./compaction.js";
import { writeCapturedTurns } from "./generic-capture.js";
import { automaticDestination, seal } from "./session.js";

function localBinding(config, id, turnId) {
  if (!id || !config?.dataDir || !isConnected(config) || config.needsApproval ||
      config.profileError || config.isCurrent?.() === false) return null;
  const { dataDir } = config;
  const detail = readStateDetail(dataDir, id);
  if (!detail.ok || !detail.state.upload) return null;
  const scoped = ensureConnectionScope(dataDir, id, config);
  if (!scoped.ok || !scoped.state.upload || scoped.state.targetPaused) return null;
  const connKey = connectionKey(config);
  const privacyGen = scoped.state.privacyGen ?? 0;
  const stillCurrent = (state = readStateDetail(dataDir, id).state) =>
    config.isCurrent?.() !== false && state?.upload && !state.targetPaused &&
    state.connKey === connKey && (state.privacyGen ?? 0) === privacyGen &&
    (!turnId || isTurnAuthorizedForCapture(state, { turnId, captureGen: privacyGen, connKey }) ||
      // A transcript may still prove the turn starts after this exact floor.
      (!state.turnAuth?.[turnId] && state.privacyFloor?.privacyGen === privacyGen));
  if (!connKey || !stillCurrent(scoped.state)) return null;
  return { connKey, privacyGen, stillCurrent, state: scoped.state };
}

// Metadata-only fallback for a missing workspace and for session closure.
// It cannot open a session or grant permission to read conversation content.
// A known target is checked directly. With no target yet we can only allow
// discovery of a workspace, and must verify its exact destination afterwards.
async function eligible(client, state, signal, discovery = false) {
  if (state.autoPaused || state.personalCheck === "blocked") return false;
  const me = await client.me(signal, { assistantScope: true });
  const projects = verifiedProjects(me);
  if (!projects) return false;
  const scope = validScope(me?.assistant_scope) ? me.assistant_scope : await assistantScope(client, signal);
  if (!scope) return false;
  const id = state.destination === "personal" ? null : state.destination === "project"
    ? state.boundProject?.id : state.initialProject !== undefined ? state.initialProject : state.project?.id;
  const allowed = project => !recordingBlock(scope, me, project);
  if (id !== undefined) return allowed(id);
  if (state.destination !== "auto") return false;
  return allowed(null) || (discovery && projects.some(project => allowed(project.id)));
}

// Shared with the transcript reader, whose turn number may only be known
// after reading the index. No session is opened by this check.
export async function beginLiveRead({ config, hostSessionId, cwd, turnId, signal, debug, reportDenied = false, resolveWorkspace }) {
  const binding = localBinding(config, hostSessionId, turnId);
  if (!binding) return null;
  const { dataDir } = config;
  const client = createClient(config);
  if (resolveWorkspace) {
    if (!await eligible(client, binding.state, signal, true).catch(() => false) || !binding.stillCurrent()) return null;
    cwd = await resolveWorkspace();
    if (!cwd || !binding.stillCurrent()) return null;
  }
  const permission = await automaticDestination(client, {
    hostSessionId, dataDir, cwd: cwd ?? process.cwd(), signal,
  }).catch(() => null);
  if (signal?.aborted || !binding.stillCurrent()) return null;
  if (!permission) {
    recordTurnAuth(dataDir, hostSessionId, turnId, { denied: true, protect: true });
    // Transcript hooks historically report refused recording to stderr.
    if (reportDenied) throw recordingDenied("automatic_memory_off", "Automatic memory is off for this session.");
    debug?.("Automatic recording paused before reading the conversation");
    return null;
  }
  const current = readStateDetail(dataDir, hostSessionId);
  if (!current.ok || !binding.stillCurrent(current.state)) return null;
  return { ...binding, client, state: current.state, cwd: cwd ?? process.cwd() };
}

export async function recordLive({
  config, hostSessionId, cwd = process.cwd(), debug, turnId, ending = false,
  scheduleIdleTimer = false, signal = deadline(CAPTURE_DEADLINE_MS),
}, read) {
  const start = await beginLiveRead({ config, hostSessionId, cwd, debug, turnId, signal });
  if (!start) return 0;
  const packet = await read(start.state);
  if (!packet || !start.stillCurrent() || signal.aborted) return 0;
  const { scan, transcriptPath, compaction } = packet;
  const guard = prepareCaptureGuard(config.dataDir, hostSessionId, config, {
    turnId: turnId ?? packet.authTurnId ?? packet.turnId, scan, transcriptPath,
  });
  if (!guard.ok || guard.privacyGen !== start.privacyGen || guard.connKey !== start.connKey) return 0;
  if (compaction) {
    observeHostCompaction(config.dataDir, hostSessionId, compaction, {
      fileId: scan?.fileId ?? guard.state.committedFileId, connKey: guard.connKey,
    });
  }
  // Some hosts identify the submitted prompt and its disk copy differently.
  // A fallback may contain only the current event, never the rejected disk row.
  let turns = packet.turns ?? [packet];
  let committedScan = scan;
  if (packet.disk) {
    const { diskTurnId, expected, actual, convert, fallback } = packet.disk;
    const disk = authorizeDiskTurn(config.dataDir, hostSessionId, config, {
      guard, scan, transcriptPath, diskTurnId, authTurnId: turnId ?? packet.authTurnId, expected, actual,
    });
    if (disk.ok) {
      const selection = selectTurnCompactions(scan, diskTurnId, guard.state, transcriptPath);
      turns = [{ turnId: diskTurnId, tagged: convert(selection) }];
    } else {
      const messages = await fallback?.();
      if (!messages?.length) return 0;
      committedScan = null;
      turns = [{ messages }];
    }
  }
  if (!turns.some(t => t.tagged?.length || t.messages?.length)) return 0;
  if (turns.some(t => t.turnId && guard.state.turnAuth?.[t.turnId] &&
      !isTurnAuthorizedForCapture(guard.state, { turnId: t.turnId, captureGen: guard.privacyGen, connKey: guard.connKey }))) return 0;
  return writeCapturedTurns(start.client, {
    config, hostSessionId, cwd, debug, signal, guard, scan: committedScan, transcriptPath,
    stillCurrent: start.stillCurrent, ending, scheduleIdleTimer,
  }, turns);
}

// Compact closes only the current extraction window. Session end also
// retires project activity. Do not let a late reply close a new destination.
export async function finishRecording({ config, hostSessionId, ending, debug = () => {} }) {
  const binding = localBinding(config, hostSessionId);
  if (!binding) return false;
  const { dataDir } = config;
  const initial = binding.state;
  const project = ending && config.memory !== "agent_memory" && initial.project?.id;
  if (!project && !initial.wrote) return false;
  const client = createClient(config);
  const stillCurrent = (state = readStateDetail(dataDir, hostSessionId).state) =>
    binding.stillCurrent(state) && state.project?.id === initial.project?.id &&
    state.engineSessionId === initial.engineSessionId && state.destination === initial.destination &&
    state.writeRevision === initial.writeRevision;
  if (!await eligible(client, initial, deadline(FLUSH_DISPATCH_MS)).catch(() => false) || !stillCurrent()) return false;
  const options = { hostSessionId, dataDir, debug, stillCurrent };
  if (project) await endActivity(client, { ...options, signal: deadline(FLUSH_DISPATCH_MS) });
  if (!initial.wrote || !stillCurrent()) return false;
  try {
    return await seal(client, { ...options, signal: deadline(FLUSH_DISPATCH_MS) });
  } catch (error) {
    debug("seal failed: " + error.message);
    return false;
  }
}
