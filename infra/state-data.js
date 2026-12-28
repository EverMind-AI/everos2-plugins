/** Disk schema, delivery ledger and pure connection/identity transitions. */
import {
  STATE_MAX_ALLOWED_TURNS,
  STATE_MAX_COMMITTED_IDS,
  STATE_MAX_COMPACTIONS,
  STATE_MAX_LEDGER_IDS,
  STATE_MAX_PROMPTS,
} from "../ports/constants.js";

export const LEDGER_KEYS = ["tasks", "lines", "states", "constraints", "experiences"];

const ENGINE_SESSION_KEYS = [
  "ledger",
  "allowedTurns",
  "allowedTurnsPath",
  "appliedCompactions",
  "appliedFileId",
  "engineCompactions",
  "engineCompactionCount",
  "pendingCompactions",
  "hasEngineTurns",
  "opened",
  "syncIntent",
];

const LOCAL_FRONTIER_KEYS = [
  "lastCommittedTurnId",
  "lastCommittedEntryIndex",
  "committedTranscriptPath",
  "committedFileId",
  "committedEngineSessionId",
  "committedMessageIds",
  "transcriptCursor",
];

const ENGINE_HISTORY_KEYS = [...ENGINE_SESSION_KEYS, ...LOCAL_FRONTIER_KEYS];

const CONNECTION_SCOPED_KEYS = [
  "wrote",
  "writeRevision",
  "captured",
  "recalled",
  "recalls",
  "project",
  "boundProject",
  "initialProject",
  "personalCheck",
  "awaitingProject",
  "recordingAnchors",
  "autoConfirmed",
  "autoPaused",
  "destination",
  "engineSessionId",
  "personalConfirmed",
  "intent",
  "live",
  "liveShown",
  "handoffReceipt",
  "writeMode",
  "engineStatus",
  "compactionGen",
  ...ENGINE_HISTORY_KEYS,
];
const MAX_SAVED_CONNECTIONS = 8;

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringList(raw, max) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string" || !item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.length > max ? out.slice(-max) : out;
}

export function emptyLedger() {
  return { tasks: [], lines: [], states: [], constraints: [], experiences: [] };
}

export function ledgerOf(state) {
  const out = emptyLedger();
  if (!isPlainObject(state?.ledger)) return out;
  for (const key of LEDGER_KEYS) {
    out[key] = stringList(state.ledger[key], STATE_MAX_LEDGER_IDS);
  }
  return out;
}

function nonEmptyLedger(raw) {
  if (!isPlainObject(raw)) return undefined;
  const parsed = {};
  let any = false;
  for (const key of LEDGER_KEYS) {
    const list = stringList(raw[key], STATE_MAX_LEDGER_IDS);
    parsed[key] = list;
    if (list.length > 0) any = true;
  }
  return any ? parsed : undefined;
}

export function mergeLedger(base, emitted) {
  const next = ledgerOf({ ledger: base });
  let changed = false;
  for (const key of LEDGER_KEYS) {
    const incoming = Array.isArray(emitted?.[key]) ? emitted[key] : [];
    if (!incoming.length) continue;
    for (const id of incoming) {
      if (typeof id === "string" && id && !next[key].includes(id)) {
        // Keep the last delivered review state of this version. Retaining its
        // older clean key would swallow a later clearing of the review.
        const version = id.split("@review:")[0];
        next[key] = next[key].filter((old) => old.split("@review:")[0] !== version);
        next[key].push(id);
        changed = true;
      }
    }
    if (next[key].length > STATE_MAX_LEDGER_IDS) {
      next[key] = next[key].slice(-STATE_MAX_LEDGER_IDS);
    }
  }
  return { ledger: nonEmptyLedger(next), changed };
}

function parseTurnAuth(raw) {
  if (!isPlainObject(raw)) return undefined;
  const out = {};
  const keys = Object.keys(raw).slice(-STATE_MAX_PROMPTS);
  for (const k of keys) {
    const v = raw[k];
    if (!isPlainObject(v) || !Number.isInteger(v.privacyGen) || v.privacyGen < 0) continue;
    out[k] = {
      privacyGen: v.privacyGen,
      ...(typeof v.connKey === "string" && v.connKey ? { connKey: v.connKey } : {}),
      ...(v.denied === true ? { denied: true } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseCursor(raw) {
  if (!isPlainObject(raw)) return undefined;
  if (
    typeof raw.path !== "string" || !raw.path
    || !Number.isInteger(raw.offset) || raw.offset < 0
    || !Number.isInteger(raw.baseIndex) || raw.baseIndex < 0
  ) {
    return undefined;
  }
  return {
    path: raw.path,
    offset: raw.offset,
    baseIndex: raw.baseIndex,
    ...(Number.isFinite(raw.ino) ? { ino: raw.ino } : {}),
    ...(typeof raw.fileId === "string" && raw.fileId ? { fileId: raw.fileId } : {}),
    ...(typeof raw.anchorHash === "string" && raw.anchorHash ? { anchorHash: raw.anchorHash } : {}),
    ...(typeof raw.activeTurnId === "string" && raw.activeTurnId ? { activeTurnId: raw.activeTurnId } : {}),
  };
}

function parsePrivacyFloor(raw) {
  if (!isPlainObject(raw)) return undefined;
  if (
    typeof raw.path !== "string" || !raw.path
    || !Number.isInteger(raw.entryIndex) || raw.entryIndex < -1
    || !Number.isInteger(raw.privacyGen) || raw.privacyGen < 0
  ) {
    return undefined;
  }
  return {
    path: raw.path,
    entryIndex: raw.entryIndex,
    privacyGen: raw.privacyGen,
    ...(Number.isFinite(raw.ino) ? { ino: raw.ino } : {}),
    ...(typeof raw.fileId === "string" && raw.fileId ? { fileId: raw.fileId } : {}),
  };
}

function parseSyncIntent(raw) {
  if (!isPlainObject(raw)) return undefined;
  if (
    !Number.isInteger(raw.engineLastSeqAtStart) || raw.engineLastSeqAtStart < 0
    || (!raw.fileId && !raw.transcriptPath)
  ) {
    return undefined;
  }
  const plannedCompactions = stringList(raw.plannedCompactions, STATE_MAX_COMPACTIONS);
  return {
    engineLastSeqAtStart: raw.engineLastSeqAtStart,
    ...(typeof raw.fileId === "string" && raw.fileId ? { fileId: raw.fileId } : {}),
    ...(typeof raw.transcriptPath === "string" && raw.transcriptPath ? { transcriptPath: raw.transcriptPath } : {}),
    ...(plannedCompactions.length > 0 ? { plannedCompactions } : {}),
    ...(Number.isInteger(raw.frontierBefore) && raw.frontierBefore >= -1 ? { frontierBefore: raw.frontierBefore } : {}),
    ...(Number.isInteger(raw.createdBySyncGen) && raw.createdBySyncGen >= 0 ? { createdBySyncGen: raw.createdBySyncGen } : {}),
    ...(Number.isInteger(raw.ownerPrivacyGen) && raw.ownerPrivacyGen >= 0 ? { ownerPrivacyGen: raw.ownerPrivacyGen } : {}),
  };
}

// A handoff receipt is local to the connection that displayed the notice.
// Never persist the sender's prose, a launch command, or the original conversation.
function parseHandoffReceipt(raw) {
  const valid = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
  if (!isPlainObject(raw) || !valid(raw.subject) || !valid(raw.project) ||
      !Array.isArray(raw.ids) || !raw.ids.length || !raw.ids.every(valid)) return null;
  const {subject, project, ids, launch} = raw;
  const out = {subject, project, ids};
  if (isPlainObject(launch) && ids.includes(launch.task) && Number.isSafeInteger(launch.at)) {
    out.launch = {task:launch.task, at:launch.at};
    if (valid(launch.thread)) out.launch.thread = launch.thread;
    if (valid(launch.prompt)) out.launch.prompt = launch.prompt;
  }
  return out;
}

function parseConnectionFields(raw) {
  const bound = isPlainObject(raw?.boundProject) && typeof raw.boundProject.id === "string" && raw.boundProject.id.trim();
  const destination = ["auto", "personal", "project"].includes(raw?.destination)
    ? raw.destination : raw?.destination === undefined && bound ? "project" : "auto";
  const ledger = nonEmptyLedger(raw?.ledger);
  const allowedTurns = stringList(raw?.allowedTurns, STATE_MAX_ALLOWED_TURNS);
  const appliedCompactions = stringList(raw?.appliedCompactions ?? raw?.seenCompactions, STATE_MAX_COMPACTIONS);
  const engineCompactions = stringList(raw?.engineCompactions, STATE_MAX_COMPACTIONS);
  const pendingCompactions = stringList(raw?.pendingCompactions, STATE_MAX_COMPACTIONS);
  const engineCompactionCount = Number.isInteger(raw?.engineCompactionCount) && raw.engineCompactionCount >= engineCompactions.length
    ? raw.engineCompactionCount
    : engineCompactions.length;
  const transcriptCursor = parseCursor(raw?.transcriptCursor);
  const syncIntent = parseSyncIntent(raw?.syncIntent);
  const handoffReceipt = parseHandoffReceipt(raw?.handoffReceipt);
  const committedMessageIds = stringList(raw?.committedMessageIds, STATE_MAX_COMMITTED_IDS);
  return {
    destination,
    ...(handoffReceipt ? {handoffReceipt} : {}),
    ...(raw?.initialProject === null || (typeof raw?.initialProject === "string" && raw.initialProject)
      ? { initialProject: raw.initialProject } : {}),
    ...(destination === "auto" && raw?.autoPaused === true ? { autoPaused: true } : {}),
    ...(destination === "auto" && raw?.autoConfirmed === true ? { autoConfirmed: true } : {}),
    ...(destination === "auto" && raw?.personalCheck !== undefined ? { personalCheck: raw.personalCheck } : {}),
    ...(destination === "auto" && raw?.awaitingProject === true ? { awaitingProject: true } : {}),
    ...(destination === "auto" && raw?.recordingAnchors ? { recordingAnchors: raw.recordingAnchors } : {}),
    ...(destination === "personal" && raw?.personalConfirmed === true ? { personalConfirmed: true } : {}),
    ...(typeof raw?.engineSessionId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(raw.engineSessionId)
      ? { engineSessionId: raw.engineSessionId } : {}),
    wrote: raw?.wrote === true,
    ...(Number.isSafeInteger(raw?.writeRevision) && raw.writeRevision > 0 ? { writeRevision: raw.writeRevision } : {}),
    ...(raw?.captured === true ? { captured: true } : {}),
    ...(raw?.recalled === true ? { recalled: true } : {}),
    recalls: Number.isInteger(raw?.recalls) && raw.recalls >= 0 ? raw.recalls : 0,
    ...(isPlainObject(raw?.boundProject) && typeof raw.boundProject.id === "string" && raw.boundProject.id
      ? { boundProject: { id: raw.boundProject.id, name: String(raw.boundProject.name ?? raw.boundProject.id) } }
      : {}),
    ...(typeof raw?.intent === "string" && raw.intent ? { intent: raw.intent } : {}),
    ...(isPlainObject(raw?.live) ? { live: raw.live } : {}),
    ...(typeof raw?.liveShown === "string" ? { liveShown: raw.liveShown } : {}),
    ...(raw?.project === null || (isPlainObject(raw?.project) && typeof raw.project.id === "string")
      ? { project: raw.project && { id: raw.project.id, name: String(raw.project.name ?? raw.project.id) } }
      : {}),
    ...(["auto", "work", "chat"].includes(raw?.writeMode) ? { writeMode: raw.writeMode } : {}),
    ...(isPlainObject(raw?.engineStatus) && typeof raw.engineStatus.key === "string"
      ? { engineStatus: raw.engineStatus }
      : {}),
    ...(ledger ? { ledger } : {}),
    ...(allowedTurns.length > 0 ? { allowedTurns } : {}),
    ...(typeof raw?.allowedTurnsPath === "string" && raw.allowedTurnsPath ? { allowedTurnsPath: raw.allowedTurnsPath } : {}),
    ...(Number.isInteger(raw?.compactionGen) && raw.compactionGen > 0 ? { compactionGen: raw.compactionGen } : {}),
    ...(appliedCompactions.length > 0 ? { appliedCompactions } : {}),
    ...(typeof raw?.appliedFileId === "string" && raw.appliedFileId ? { appliedFileId: raw.appliedFileId } : {}),
    ...(engineCompactions.length > 0 ? { engineCompactions } : {}),
    ...(engineCompactionCount > 0 ? { engineCompactionCount } : {}),
    ...(pendingCompactions.length > 0 ? { pendingCompactions } : {}),
    ...(typeof raw?.lastCommittedTurnId === "string" && raw.lastCommittedTurnId
      ? { lastCommittedTurnId: raw.lastCommittedTurnId }
      : {}),
    ...(Number.isInteger(raw?.lastCommittedEntryIndex) && raw.lastCommittedEntryIndex >= 0
      ? { lastCommittedEntryIndex: raw.lastCommittedEntryIndex }
      : {}),
    ...(typeof raw?.committedTranscriptPath === "string" && raw.committedTranscriptPath
      ? { committedTranscriptPath: raw.committedTranscriptPath }
      : {}),
    ...(typeof raw?.committedFileId === "string" && raw.committedFileId
      ? { committedFileId: raw.committedFileId }
      : {}),
    ...(typeof raw?.committedEngineSessionId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(raw.committedEngineSessionId)
      ? { committedEngineSessionId: raw.committedEngineSessionId }
      : {}),
    ...(committedMessageIds.length > 0 ? { committedMessageIds } : {}),
    ...(raw?.hasEngineTurns === true ? { hasEngineTurns: true } : {}),
    ...(raw?.opened === true ? { opened: true } : {}),
    ...(transcriptCursor ? { transcriptCursor } : {}),
    ...(syncIntent ? { syncIntent } : {}),
  };
}

function parseSavedConnections(raw) {
  if (!isPlainObject(raw)) return undefined;
  const out = {};
  for (const key of Object.keys(raw).slice(-MAX_SAVED_CONNECTIONS)) {
    if (isPlainObject(raw[key])) out[key] = parseConnectionFields(raw[key]);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// Missing means a legacy state whose project still needs to be resolved.
// A damaged recorded value must never be treated as a new conversation.
function validInitialProject(state) {
  if (!isPlainObject(state)) return false;
  if ("destination" in state && !["auto", "personal", "project"].includes(state.destination)) return false;
  if ("personalConfirmed" in state && typeof state.personalConfirmed !== "boolean") return false;
  if ("boundProject" in state && state.boundProject !== null && !(isPlainObject(state.boundProject) &&
      typeof state.boundProject.id === "string" && state.boundProject.id.trim().length > 0)) return false;
  if (state.destination === "project" && state.boundProject === null) return false;
  if ("project" in state && !(state.project === null || (isPlainObject(state.project) &&
      typeof state.project.id === "string" && state.project.id.trim().length > 0))) return false;
  if ("autoPaused" in state && typeof state.autoPaused !== "boolean") return false;
  if ("recordingAnchors" in state && !(Array.isArray(state.recordingAnchors) &&
      state.recordingAnchors.length >= 1 && state.recordingAnchors.length <= 2 &&
      state.recordingAnchors.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)))) return false;
  if ("awaitingProject" in state && (state.awaitingProject !== true || state.initialProject !== null || !state.recordingAnchors)) return false;
  if ("personalCheck" in state) {
    const check = state.personalCheck;
    return state.initialProject === null && (check === "blocked" || check === "verified" ||
      (Array.isArray(check) && check.length >= 1 && check.length <= 2 &&
       check.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))));
  }
  return !("initialProject" in state) || state.initialProject === null ||
    (typeof state.initialProject === "string" && state.initialProject.trim().length > 0);
}

export function isValidDiskState(raw) {
  if (!validInitialProject(raw)) return false;
  if (isPlainObject(raw.savedConnections) && !Object.values(raw.savedConnections).every(validInitialProject)) return false;
  // Legacy files before the upload switch may omit `upload`, which defaults to true;
  // any present non-boolean value (`"false"`, `0`, `null`, etc.) is structurally corrupt.
  if ("upload" in raw && typeof raw.upload !== "boolean") return false;
  if ("targetPaused" in raw && typeof raw.targetPaused !== "boolean") return false;
  if ("paused" in raw && typeof raw.paused !== "boolean") return false;
  if (raw.paused === true && raw.upload !== false) return false;
  if ("protectHistory" in raw && typeof raw.protectHistory !== "boolean") return false;
  if ("privacyGen" in raw && (!Number.isInteger(raw.privacyGen) || raw.privacyGen < 0)) return false;
  if ("hadOffGap" in raw && typeof raw.hadOffGap !== "boolean") return false;
  if ("compactionGen" in raw && (!Number.isInteger(raw.compactionGen) || raw.compactionGen < 0)) return false;
  if ("turnAuth" in raw && !isPlainObject(raw.turnAuth)) return false;
  if ("privacyFloor" in raw && !isPlainObject(raw.privacyFloor)) return false;
  return true;
}

export function parseState(raw) {
  const connFields = parseConnectionFields(raw);
  const turnAuth = parseTurnAuth(raw?.turnAuth);
  const privacyFloor = parsePrivacyFloor(raw?.privacyFloor);
  const savedConnections = parseSavedConnections(raw?.savedConnections);
  return {
    wrote: connFields.wrote,
    ...(connFields.writeRevision ? { writeRevision: connFields.writeRevision } : {}),
    warned: raw?.warned === true,
    recalls: connFields.recalls,
    prompts: isPlainObject(raw?.prompts) ? raw.prompts : {},
    upload: raw?.upload !== false,
    ...(raw?.targetPaused === true ? { targetPaused: true } : {}),
    ...(raw?.protectHistory === true ? { protectHistory: true } : {}),
    ...(typeof raw?.transcriptPath === "string" && raw.transcriptPath ? { transcriptPath: raw.transcriptPath } : {}),
    ...(Number.isInteger(raw?.privacyGen) && raw.privacyGen > 0 ? { privacyGen: raw.privacyGen } : {}),
    ...(raw?.hadOffGap === true ? { hadOffGap: true } : {}),
    ...(turnAuth ? { turnAuth } : {}),
    ...(privacyFloor ? { privacyFloor } : {}),
    ...(typeof raw?.connKey === "string" && raw.connKey ? { connKey: raw.connKey } : {}),
    ...(savedConnections ? { savedConnections } : {}),
    ...connFields,
  };
}

function extractConnectionFields(state) {
  const snap = {};
  for (const key of CONNECTION_SCOPED_KEYS) {
    if (key in state) snap[key] = state[key];
  }
  return parseConnectionFields(snap);
}

/**
 * Pure helper that transitions `cur` to `nextKey` (saving the previous
 * connection's scoped caches and restoring `nextKey`'s), while preserving
 * global privacy fields (`upload`, `privacyGen`, `hadOffGap`, `turnAuth`,
 * `privacyFloor`, `prompts`, `transcriptPath`).
 */
export function applyConnectionScope(cur, nextKey) {
  if (!nextKey) return { state: cur, changed: false, switched: false };
  if (!cur.connKey) {
    return { state: { ...cur, connKey: nextKey }, changed: true, switched: false };
  }
  if (cur.connKey === nextKey) {
    return { state: cur, changed: false, switched: false };
  }
  const saved = { ...(cur.savedConnections ?? {}) };
  saved[cur.connKey] = extractConnectionFields(cur);
  const restored = saved[nextKey] ? parseConnectionFields(saved[nextKey]) : parseConnectionFields({});
  delete saved[nextKey];
  const next = {
    warned: cur.warned,
    prompts: cur.prompts,
    upload: cur.upload,
    ...(cur.protectHistory ? { protectHistory: true } : {}),
    ...(cur.transcriptPath ? { transcriptPath: cur.transcriptPath } : {}),
    ...(cur.privacyGen ? { privacyGen: cur.privacyGen } : {}),
    ...(cur.hadOffGap ? { hadOffGap: true } : {}),
    ...(cur.turnAuth ? { turnAuth: cur.turnAuth } : {}),
    ...(cur.privacyFloor ? { privacyFloor: cur.privacyFloor } : {}),
    connKey: nextKey,
    ...(Object.keys(saved).length > 0 ? { savedConnections: saved } : {}),
    ...restored,
  };
  if (cur.destination === "personal") {
    next.destination = "personal";
    next.project = null;
    next.personalConfirmed = restored.destination === "personal" && restored.personalConfirmed === true;
    delete next.boundProject;
    delete next.live;
    delete next.liveShown;
  }
  return { state: next, changed: true, switched: true };
}

/** A purged identity's delivery and write checkpoints describe a different engine session.
 * Preserve the local transcript frontier so ordinary Stop capture never replays pre-purge compactions. */
export function replaceEngineIdentity(state, id) {
  if (state.engineSessionId === id) return state;
  const next = { ...state, engineSessionId: id, wrote: false, compactionGen: (state.compactionGen ?? 0) + 1 };
  for (const key of ENGINE_SESSION_KEYS) delete next[key];
  return next;
}
