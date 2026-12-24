import { serviceFailure, sessionConflict, recordingDenied } from "#everos/errors";
import { createHash } from "node:crypto";
import { normalizeRemote, resolveAnchors } from "../project/anchors.js";
import { maybeConsolidate, scheduleIdleConsolidation } from "./consolidate.js";
import { ADD_MAX_MESSAGES, AGENT_NAME, COMMAND_PREFIX } from "../../ports/constants.js";
import { assistantScope } from "#everos/memory-client";
import { memoryPolicy, validScope, verifiedProjects } from "../connection/connection-policy.js";
import { sessionBinding } from "./session-policy.js";
import { applyConnectionScope, connectionKey, engineSessionIdFor, mutateState, nextEngineSessionId, readState, readStateDetail, recordTurnAuth, replaceEngineIdentity, requestToolRefresh, sessionIdFor } from "#everos/session-store";

/** Desired engine session write mode for a plugin memory setting (`undefined` lets the engine default to `auto`). */
export function wantedWriteMode(memory) {
  return memory === "agent_memory" ? "work" : undefined;
}

/**
 * Open a session once, verifying a 409 when `mode` was sent: a 409 can come
 * from a real subject/agent/parent/project mismatch (never swallowed) OR from
 * resuming an older `auto` session under `mode: "work"`. Re-checking with the
 * exact same identity and project/anchor parameters minus `mode` lets the
 * engine validate the destination; if that re-check ALSO fails, mark the error
 * so callers abort the write instead of silently appending.
 */
async function openOrVerifyMode(client, body, signal, debug) {
  try {
    return await client.openSession(body, signal);
  } catch (error) {
    if (serviceFailure(error) !== "conflict" || !body.mode) throw error;
    const { mode: _omitted, ...withoutMode } = body;
    debug?.(`session ${body.id}: 409 with mode=${body.mode}; verifying existing session without mode`);
    try {
      return await client.openSession(withoutMode, signal);
    } catch (verifyError) {
      verifyError.modeReverifyFailed = true;
      throw verifyError;
    }
  }
}

/**
 * `POST /sessions` with the anchors, dropping the less specific ones when they
 * match several of the caller's projects (422): the remote names the
 * repository, the path is only where it is checked out. With no anchor left the
 * session is the caller's own, in no project - never a reason to lose the turn.
 */
async function openWithAnchors(client, id, anchors, mode, signal, debug, sourceHost) {
  const tries = [anchors, anchors.slice(0, 1), []].filter((a, i, all) => i === 0 || a.length < all[i - 1].length);
  for (const [i, attempt] of tries.entries()) {
    try {
      const body = { id, agent: { name: sourceHost }, anchors: attempt, ...(mode ? { mode } : {}) };
      return await openOrVerifyMode(client, body, signal, debug);
    } catch (error) {
      if (error.modeReverifyFailed || serviceFailure(error) !== "invalid" || i === tries.length - 1) throw error;
      debug(`anchors ${JSON.stringify(attempt)} refused (${error.message}); trying ${JSON.stringify(tries[i + 1])}`);
    }
  }
  return null; // unreachable: the last attempt either returns or throws
}

/** Keep where the engine put the session, for the status line and the status command. */
function noteProject(dataDir, hostSessionId, projectId, mode, { opened = false, expectedConnKey = null, expectedEngineId = null } = {}) {
  const saved = mutateState(dataDir, hostSessionId, (state) => {
    const known = state.boundProject ?? state.project;
    const markOpened = opened
      && (!expectedConnKey || state.connKey === expectedConnKey)
      && (!expectedEngineId || (state.engineSessionId ?? sessionIdFor(hostSessionId)) === expectedEngineId);
    return { ...state,
      project: projectId === undefined ? undefined
        : projectId ? { id: projectId, name: known?.id === projectId ? known.name : projectId } : null,
      autoConfirmed: state.destination === "auto" && projectId !== undefined && state.initialProject === projectId,
      personalConfirmed: state.destination === "personal" && projectId === null,
      ...(markOpened ? { opened: true } : {}),
      ...(["auto", "chat", "work"].includes(mode) ? { writeMode: mode } : {}),
    };
  });
  if (!saved.ok) throw new Error("could not persist the session destination");
}

/** An explicit session binding wins over every directory anchor. */
export async function openSession(client, { hostSessionId, dataDir, cwd, memory, signal, debug, projectId, bindingKey, resolved = false, replayingHistory = false, sourceHost = AGENT_NAME }) {
  const mode = wantedWriteMode(memory);
  const base = sessionIdFor(hostSessionId);
  // Explicit project sync verifies the target on its own engine before saving
  // the new connection, destination and any replacement id in one state write.
  const currentBinding = () => applyConnectionScope(readState(dataDir, hostSessionId), bindingKey).state;
  const binding = currentBinding();
  let id = binding.engineSessionId ?? base;
  const { boundProject, destination } = binding;
  const personal = destination === "personal";
  if (personal && projectId) throw sessionConflict("conflict", "personal mode cannot open a project session");
  const project = personal ? undefined : projectId ?? (destination === "project" ? boundProject?.id : undefined);
  if (destination === "project" && !project) throw new Error("the locked project is missing; run sync with a project id");
  const saveIdentity = (confirmedPersonal = false) => {
    if (bindingKey) return;
    const current = readState(dataDir, hostSessionId);
    const needId = id !== base && current.engineSessionId !== id;
    const needConfirm = confirmedPersonal && current.destination === "personal" && !current.personalConfirmed;
    if (!needId && !needConfirm) return;
    if (!mutateState(dataDir, hostSessionId, (cur) => ({
      ...(needId ? replaceEngineIdentity(cur, id) : cur),
      ...(confirmedPersonal && cur.destination === "personal" ? { personalConfirmed: true } : {}),
    })).ok) {
      throw new Error("could not persist the replacement session identity");
    }
  };
  const requirePersonal = (session) => {
    if (session?.project_id !== null) {
      throw sessionConflict("conflict", "personal mode requires an engine-confirmed personal session; start a new session or forget this session in Console");
    }
    return session;
  };
  const checkLatest = (session) => {
    const latest = currentBinding();
    if (resolved && session?.project_id !== (project ?? null)) {
      throw sessionConflict("destination_changed", "Session destination changed; skipping automatic memory.");
    }
    if (personal || latest.destination === "personal") return requirePersonal(session);
    if (!projectId && latest.destination === "project" && latest.boundProject?.id && session?.project_id !== latest.boundProject.id) {
      throw sessionConflict("conflict", "session destination changed while opening; refusing to write to a different project");
    }
    return session;
  };
  const cachedAttempt = Number(/-r(\d+)$/.exec(id)?.[1]);
  let attempt = Number.isSafeInteger(cachedAttempt) && cachedAttempt >= 2 && nextEngineSessionId(base, cachedAttempt) === id ? cachedAttempt + 1 : 2;
  for (let probes = 0; ; probes += 1) {
    try {
      const session = project
        ? await openOrVerifyMode(client, { id, agent: { name: sourceHost }, project_id: project, ...(mode ? { mode } : {}) }, signal, debug)
        : await openWithAnchors(client, id, personal || resolved ? [] : resolveAnchors(cwd), mode, signal, debug, sourceHost);
      checkLatest(session);
      saveIdentity(session?.project_id === null);
      return session;
    } catch (error) {
      // A host id is not proof of destination. This also checks a conflicting
      // replacement after 410, before its identity can be used for any writes.
      const nowPersonal = personal || currentBinding().destination === "personal";
      if (error.modeReverifyFailed || serviceFailure(error) === "destination_changed") throw error;
      if (serviceFailure(error) === "conflict" && nowPersonal) {
        const existing = requirePersonal(await client.getSession(id, signal));
        saveIdentity(true);
        return existing;
      }
      if (serviceFailure(error) === "conflict" && resolved && destination === "auto") {
        // Do not let a conflicting replacement rebind later tools or status.
        const existing = checkLatest(await client.getSession(id, signal));
        saveIdentity();
        return existing;
      }
      if (serviceFailure(error) === "conflict" && !resolved) saveIdentity();
      if (replayingHistory || serviceFailure(error) !== "gone" || probes === 16) throw error;
      id = nextEngineSessionId(base, attempt++);
      if (resolved && destination === "auto" && !binding.autoConfirmed && !binding.hasEngineTurns && !binding.wrote) {
        // A fresh checkout match cannot prove the destination of a purged
        // conversation. Resume only an existing, same-target replacement.
        const replacement = await client.getSession(id, signal).catch(probe => {
          if (serviceFailure(probe) === "missing" || serviceFailure(probe) === "gone") return null;
          throw probe;
        });
        if (!replacement || replacement.project_id !== (project ?? null)) throw error;
      }
    }
  }
}

/** Skip steady-state POST /sessions when live /me confirms the already-bound session. */
function canSkipOpenSession(allowed, { hostSessionId, dataDir, memory, replayingHistory, sourceHost }) {
  if (replayingHistory || sourceHost !== AGENT_NAME || allowed?.unrestricted) return null;
  const server = allowed?.serverSession;
  if (server?.status !== "ok") return null;
  if (!Number.isInteger(server.last_seq) || server.last_seq < 0) return null;
  const state = readState(dataDir, hostSessionId);
  const engineId = state.engineSessionId || sessionIdFor(hostSessionId);
  if (server.id !== engineId) return null;
  if (!allowed.connKey || state.connKey !== allowed.connKey) return null;
  const expectedProject = allowed.project?.id ?? null;
  if (server.project_id !== expectedProject) return null;
  const wantedMode = wantedWriteMode(memory);
  const modeOk = !wantedMode || server.mode === wantedMode || (typeof server.mode === "string" && state.writeMode === server.mode);
  if (!modeOk) return null;
  const confirmed = state.destination === "auto"
    ? state.autoConfirmed === true
      && state.initialProject === expectedProject
      && (expectedProject === null ? state.project === null : state.project?.id === expectedProject)
    : state.destination === "personal"
      ? state.personalConfirmed === true && expectedProject === null && state.project === null
      : state.destination === "project"
        ? state.boundProject?.id === expectedProject
          && state.project?.id === expectedProject
          && (state.opened === true || state.hasEngineTurns === true || state.wrote === true || Boolean(state.writeMode))
        : false;
  if (!confirmed) return null;
  return {
    id: engineId,
    project: expectedProject,
    lastSeq: server.last_seq,
  };
}

/**
 * Open the host session's engine session (create-or-return), with its agent and
 * anchors, and return its id. One host session is one engine session, for its
 * whole life: an ended session is reopened by the next message written to it, so
 * a compaction or a resume goes on in the same session.
 *
 * Auto mode keeps an existing session's destination on 409. Explicit locks
 * refuse conflicts; personal mode verifies the engine binding in openSession.
 */
export async function ensureSessionDetail(client, { hostSessionId, dataDir, cwd, memory, signal, debug, permission, replayingHistory = false, sourceHost = AGENT_NAME, allowDeferredUpload = false, expectedPrivacyGen, forceOpen = false }) {
  const allowed = permission ?? await automaticDestination(client, { hostSessionId, dataDir, cwd, signal, replayingHistory, allowDeferredUpload, expectedPrivacyGen });
  if (!allowed) {
    // Stop may be the only live hook. A failed replay did not observe a new
    // private turn, so it must neither create nor clear a privacy gap.
    if (!replayingHistory) recordTurnAuth(dataDir, hostSessionId, null, { denied: true, protect: true });
    throw recordingDenied("automatic_memory_off", "Automatic memory is off for this session.");
  }
  if (!forceOpen) {
    const confirmed = canSkipOpenSession(allowed, { hostSessionId, dataDir, memory, replayingHistory, sourceHost });
    if (confirmed) {
      debug?.(`session ${confirmed.id}: confirmed via /me, skipping POST /sessions`);
      return confirmed;
    }
  }
  let project;
  let lastSeq = 1;
  try {
    const session = await openSession(client, { hostSessionId, dataDir, cwd, memory, signal, debug, sourceHost,
      projectId: allowed.project?.id, resolved: !allowed.unrestricted, replayingHistory });
    project = session?.project_id;
    lastSeq = session?.last_seq ?? 0;
    if (readState(dataDir, hostSessionId).destination === "personal" && project !== null) {
      throw sessionConflict("conflict", "personal mode requires an engine-confirmed personal session; start a new session or forget this session in Console");
    }
    noteProject(dataDir, hostSessionId, project, session?.mode, {
      opened: true,
      expectedConnKey: allowed.connKey,
      expectedEngineId: session?.id,
    });
    debug(`session ${session.id}: project ${project ?? "none"}`);
  } catch (error) {
    if (!allowed.unrestricted && ((!replayingHistory && serviceFailure(error) === "gone") || serviceFailure(error) === "destination_changed")) {
      mutateState(dataDir, hostSessionId, (state) => {
        if (state.destination !== "auto" || state.initialProject !== (allowed.project?.id ?? null) ||
            state.connKey !== allowed.connKey || state.privacyGen !== allowed.privacyGen) return null;
        return { ...state, autoPaused: true };
      });
    }
    if (!allowed.unrestricted || serviceFailure(error) !== "conflict" || error.modeReverifyFailed || readState(dataDir, hostSessionId).destination !== "auto") throw error;
    try {
      const existing = await client.getSession(engineSessionIdFor(dataDir, hostSessionId), signal);
      project = existing.project_id;
      lastSeq = existing.last_seq ?? 1;
    }
    catch (probeError) { debug(`session destination unknown: ${probeError.message}`); }
    if (readState(dataDir, hostSessionId).destination === "personal" && project !== null) {
      throw sessionConflict("conflict", "personal mode requires an engine-confirmed personal session; start a new session or forget this session in Console");
    }
    // Unknown is not personal, and must not reuse an earlier cached project.
    noteProject(dataDir, hostSessionId, project, undefined, {
      opened: project !== undefined,
      expectedConnKey: allowed.connKey,
      expectedEngineId: engineSessionIdFor(dataDir, hostSessionId),
    });
    debug(`session ${engineSessionIdFor(dataDir, hostSessionId)} exists, opened differently (${error.message}); writing to it`);
  }
  return { id: engineSessionIdFor(dataDir, hostSessionId), project, lastSeq };
}

export async function ensureSession(client, opts) {
  return (await ensureSessionDetail(client, opts)).id;
}

export async function sessionProject(client, opts) {
  const { project } = await ensureSessionDetail(client, opts);
  return project;
}

/** An anchor as the engine compares it (`normalize_anchor`): a remote as `host/path`, a path without trailing slashes. */
function spelled(kind, value) {
  const text = String(value ?? "").trim();
  if (kind === "git_remote") return `${kind}=${normalizeRemote(text)}`;
  if (kind === "path") return `${kind}=${text.replace(/[/\\]+$/, "") || text.slice(0, 1)}`;
  return `${kind}=${text}`;
}

/**
 * Where the session goes, for the line SessionStart shows: the project the
 * engine holds it in when it is open there already (a resumed session), else
 * the one its first turn will open it in. Nothing is opened here: a session is
 * opened before the first recall or capture.
 *
 * Match before checking write access. Filtering out a viewer's project first
 * could send a conversation in its repository to personal memory instead.
 * For multiple matches prefer the Git origin, otherwise pause.
 *
 * Returns {id, name}, null (no project), or undefined (the engine could not say).
 */
export async function whereSessionGoes(client, opts) {
  return (await sessionLocation(client, opts)).project;
}

function initialProjectOf(state) {
  return state.initialProject !== undefined ? state.initialProject
    : state.project === null ? null : state.project?.id;
}

function expectedProjectId(state) {
  if (state.destination === "personal") return undefined;
  if (state.destination === "project") return state.boundProject?.id || undefined;
  const id = initialProjectOf(state);
  return typeof id === "string" && id ? id : undefined;
}

function validProjectId(value) {
  return value === null || (typeof value === "string" && value.trim().length > 0);
}

export async function sessionLocation(client, { hostSessionId, dataDir, cwd, me, signal, replayingHistory = false }) {
  const state = readState(dataDir, hostSessionId);
  const { destination, boundProject, writeMode } = state;
  // Earlier plugins stored the confirmed session destination in project.
  // Losing access to that session must not turn it into a personal one.
  const initialProject = initialProjectOf(state);
  const engineId = engineSessionIdFor(dataDir, hostSessionId);
  const embeddedSession = me?.session && me.session.id === engineId && (me.session.status === "ok" || me.session.status === "missing")
    ? me.session
    : null;
  const okServerSession = embeddedSession?.status === "ok" ? embeddedSession : undefined;
  if (state.autoPaused) return { project: undefined, writeMode };
  if (destination === "personal") return { project: null, writeMode, ...(okServerSession ? { serverSession: okServerSession } : {}) };
  if (destination === "project") return { project: boundProject, writeMode, ...(okServerSession ? { serverSession: okServerSession } : {}) };
  const named = (id) => (id ? { id, name: me?.projects?.find((p) => p.id === id)?.name ?? id } : null);
  let existing = null;
  let missing = false;
  if (embeddedSession) {
    if (embeddedSession.status === "ok") existing = embeddedSession;
    else missing = true;
  } else {
    try {
      existing = await client.getSession(engineId, signal);
    } catch (error) {
      if (replayingHistory && serviceFailure(error) === "gone") throw error;
      if (serviceFailure(error) !== "missing" && !(serviceFailure(error) === "gone" && initialProject !== undefined)) return { project: undefined, writeMode };
      missing = serviceFailure(error) === "missing";
    }
  }
  if (existing) {
    if (!validProjectId(existing.project_id)) return { project: undefined, writeMode };
    const existingMode = ["auto", "chat", "work"].includes(existing.mode) ? existing.mode : writeMode;
    const hasEngineTurns = Number.isInteger(existing.last_seq) && existing.last_seq > 0;
    if (initialProject !== undefined && initialProject !== existing.project_id) return { project: undefined, writeMode };
    return {
      project: named(existing.project_id),
      writeMode: existingMode,
      hasEngineTurns,
      serverSession: {
        status: "ok",
        id: existing.id ?? engineId,
        project_id: existing.project_id,
        mode: existing.mode,
        last_seq: existing.last_seq,
      },
    };
  }
  // An older hook pinned null even when it never opened a session. With no
  // original checkout or server record, a later directory cannot prove that
  // this conversation started outside a project.
  if (initialProject === null && !state.personalCheck && !state.autoConfirmed && !state.hasEngineTurns && !state.wrote) {
    return { project: undefined, writeMode };
  }
  // A refused first turn has no server session. Recheck its original checkout
  // after joining, never a different directory, a purged or an existing session.
  const retry = initialProject === null && missing && state.recordingAnchors &&
    (state.awaitingProject || state.protectHistory) && state.personalCheck !== "blocked" &&
    !state.autoConfirmed && !state.hasEngineTurns && !state.wrote;
  if (initialProject !== undefined && !retry) return { project: named(initialProject), writeMode };
  return workspaceLocation(client, { cwd, me, signal, writeMode, retry, state });
}

// This lookup deliberately ignores the session pin. A checkout may change
// while the conversation continues to belong to its original project.
export async function workspaceLocation(client, { cwd, me, signal, writeMode, retry = false, state }) {
  const anchors = resolveAnchors(cwd);
  const mine = me?.projects;
  if (!Array.isArray(mine) || !anchors.length) return { project: undefined, writeMode };

  let held;
  if (mine.every((p) => p?.id && Array.isArray(p.anchors))) {
    held = mine;
  } else {
    try {
      held = await Promise.all(mine.map((p) => client.getProject(p.id, signal)));
      if (held.some((p, i) => !p?.id || p.id !== mine[i].id || !Array.isArray(p.anchors))) {
        return { project: undefined, writeMode };
      }
    } catch {
      return { project: undefined, writeMode };
    }
  }
  const hitsFor = (attempt) => new Set(attempt.map((a) => spelled(a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1))));
  const personalCheck = [...hitsFor(anchors)].map(anchor => createHash("sha256").update(anchor).digest("hex"));
  if (retry && state.recordingAnchors.join() !== personalCheck.join()) return { project: undefined, writeMode };
  const hits = (attempt) => {
    const wanted = hitsFor(attempt);
    return held.filter((p) => (p.anchors ?? []).some((a) => wanted.has(spelled(a.kind, a.value))));
  };
  if (anchors.join("\n") !== resolveAnchors(cwd).join("\n")) return { project: undefined, writeMode };
  const all = hits(anchors);
  if (!all.length) {
    // /me no longer lists a project after removal. Do not send a path, Git
    // remote, or conversation to find out if this fallback is safe.
    return { project: null, writeMode, personalCheck };
  }
  const found = all.length > 1 ? hits(anchors.slice(0, 1)) : all;
  return { project: found.length === 1 ? { id: found[0].id, name: found[0].name } : undefined, writeMode,
    ...(retry ? { retryAnchors: personalCheck } : {}) };
}

export async function automaticDestination(client, options) {
  return (await automaticDecision(client, options)).destination;
}

function uploadAllowed(state, { allowDeferredUpload = false, expectedPrivacyGen } = {}) {
  if (state.upload) return true;
  return Boolean(
    allowDeferredUpload
    && expectedPrivacyGen !== undefined
    && (state.privacyGen ?? 0) === expectedPrivacyGen
  );
}

// Hooks and the session-start notice must use the same decision. A blocked
// capture destination is always null (including readonly projects, which set
// canRecall=true, canCapture=false and recallProject without opening a session).
export async function automaticDecision(client, options) {
  const paused = (reason, extra = {}) => ({ destination: null, canRecall: false, canCapture: false, mode: null, reason, ...extra });
  const { hostSessionId, dataDir, signal, allowDeferredUpload = false, expectedPrivacyGen } = options;
  const start = readStateDetail(dataDir, hostSessionId);
  if (!start.ok || !uploadAllowed(start.state, { allowDeferredUpload, expectedPrivacyGen }) || start.state.targetPaused) return paused("local");
  const engineId = engineSessionIdFor(dataDir, hostSessionId);
  const initial = initialProjectOf(start.state);
  const needAnchors = start.state.destination === "auto"
    && (initial === undefined || (
      initial === null
      && !start.state.autoConfirmed
      && !start.state.hasEngineTurns
      && !start.state.wrote
      && (start.state.awaitingProject || start.state.protectHistory)
    ));
  const me = options.me ?? await client.me(signal, { assistantScope: true, anchors: needAnchors, sessionId: engineId });
  if (!verifiedProjects(me)) return paused("identity");
  const scope = validScope(me?.assistant_scope) ? me.assistant_scope : await assistantScope(client, signal);
  if (!scope) return paused("scope");
  const where = await sessionLocation(client, { ...options, me });
  if (where.project === undefined) return paused("unresolved");
  const id = where.project?.id ?? null;
  const policy = memoryPolicy(scope, me, id);
  const reason = policy.reason;
  if (where.retryAnchors && reason) {
    if (policy.canRecall && !policy.canCapture) {
      return paused(reason, { canRecall: true, canCapture: false, mode: policy.mode, recallProject: where.project });
    }
    return paused(reason);
  }
  // A blocked session has no server record. Pin it locally too so moving
  // to a different checkout cannot enable capture of its earlier turns.
  const saved = mutateState(dataDir, hostSessionId, (state) => {
    if (state.connKey !== start.state.connKey || !uploadAllowed(state, { allowDeferredUpload, expectedPrivacyGen }) || state.privacyGen !== start.state.privacyGen) return null;
    if (where.retryAnchors && state.destination === "auto" && state.initialProject === null &&
        state.recordingAnchors?.join() === where.retryAnchors.join() && state.personalCheck !== "blocked" &&
        !state.autoConfirmed && !state.hasEngineTurns && !state.wrote) {
      return { ...state, initialProject: id, project: where.project, personalCheck: undefined,
        recordingAnchors: undefined, awaitingProject: undefined, hadOffGap: true, protectHistory: true };
    }
    if (state.destination !== "auto" || state.initialProject !== undefined) return null;
    return { ...state, initialProject: id, personalCheck: where.personalCheck, recordingAnchors: where.personalCheck };
  });
  if (!saved.ok || saved.state.connKey !== start.state.connKey || !uploadAllowed(saved.state, { allowDeferredUpload, expectedPrivacyGen }) ||
      saved.state.privacyGen !== start.state.privacyGen ||
      saved.state.destination !== start.state.destination ||
      (saved.state.destination === "auto" && saved.state.initialProject !== id)) return paused("changed");
  if (saved.state.personalCheck === "blocked") return paused("former_project");
  const confirmedPersonal = saved.state.autoConfirmed === true && where.serverSession?.status === "ok";
  const check = saved.state.personalCheck === "verified" && !saved.state.awaitingProject && confirmedPersonal
    ? null
    : (saved.state.recordingAnchors ?? saved.state.personalCheck);
  if (policy.canRecall && !policy.canCapture) {
    return paused(reason, { canRecall: true, canCapture: false, mode: policy.mode, recallProject: where.project });
  }
  if (reason && reason !== "outside") return paused(reason);
  if (Array.isArray(check)) {
    // The first location is pinned before I/O. Timeouts and process restarts
    // retry those hashes, even if the assistant has since changed directory.
    let result;
    try {
      result = await client.recordingCheck(check, signal);
    } catch (error) {
      return paused(reason ?? (serviceFailure(error) === "missing" ? "check_unavailable" : "scope"));
    }
    if (typeof result?.pause !== "boolean") return paused("scope");
    // Approval can race /me. An unmatched request that stopped being pending
    // must not silently fall through to personal recording after rejection.
    if (saved.state.awaitingProject) return paused(result.pending_approval ? "pending_approval" : "unresolved");
    const verified = mutateState(dataDir, hostSessionId, (state) => {
      if (!uploadAllowed(state, { allowDeferredUpload, expectedPrivacyGen }) || state.connKey !== saved.state.connKey ||
          state.privacyGen !== saved.state.privacyGen || state.destination !== "auto" ||
          state.initialProject !== null || state.awaitingProject || state.personalCheck === "blocked" ||
          (state.recordingAnchors ?? state.personalCheck)?.join?.() !== check.join()) return null;
      if (result.pending_approval) return { ...state, awaitingProject: true, recordingAnchors: check,
        personalCheck: check, hadOffGap: true, protectHistory: true, privacyFloor: undefined };
      return { ...state, recordingAnchors: check, personalCheck: result.pause ? "blocked" : "verified" };
    });
    if (!verified.written) return paused("changed");
    if (result.pending_approval) return paused("pending_approval");
    if (result.pause) return paused("former_project");
  }
  if (reason) return paused(reason);
  if (saved.written && id && saved.state.protectHistory) requestToolRefresh(dataDir);
  const { personalCheck: _private, retryAnchors: _retry, serverSession, ...destination } = where;
  return {
    destination: {
      ...destination,
      connKey: saved.state.connKey,
      privacyGen: saved.state.privacyGen,
      ...(serverSession ? { serverSession } : {}),
    },
    canRecall: true,
    canCapture: true,
    mode: policy.mode,
    reason: null,
  };
}

function authStillValid(dataDir, hostSessionId, { expectedPrivacyGen, expectedConnKey, allowDeferredUpload = false }) {
  const detail = readStateDetail(dataDir, hostSessionId);
  return detail.ok && authorized(detail.state, expectedPrivacyGen, expectedConnKey, { allowDeferredUpload });
}

function authorized(state, expectedPrivacyGen, expectedConnKey, { allowDeferredUpload = false } = {}) {
  if (state.targetPaused) return false;
  if (!uploadAllowed(state, { allowDeferredUpload, expectedPrivacyGen })) return false;
  if (expectedPrivacyGen !== undefined && (state.privacyGen ?? 0) !== expectedPrivacyGen) return false;
  if (expectedConnKey && state.connKey && state.connKey !== expectedConnKey) return false;
  return true;
}

/**
 * Post one turn. Re-verifies authorization before opening and before each batch
 * so `/off` or connection changes immediately stop further writes.
 */
export async function writeTurn(
  client,
  {
    hostSessionId,
    dataDir,
    cwd,
    memory,
    messages,
    signal,
    debug,
    expectedPrivacyGen,
    expectedConnKey,
    onBatchCommitted,
    onPersistenceFailure,
    sessionOpened = false,
    config = null,
    scheduleIdleTimer = false,
    skipIfRotated = false,
    stillCurrent,
  },
) {
  if (stillCurrent?.() === false || !authStillValid(dataDir, hostSessionId, { expectedPrivacyGen, expectedConnKey })) {
    debug?.("writeTurn aborted: upload/privacy generation changed before openSession");
    return 0;
  }
  const engineIdBefore = engineSessionIdFor(dataDir, hostSessionId);
  if (!sessionOpened) {
    await ensureSessionDetail(client, { hostSessionId, dataDir, cwd, memory, signal, debug });
  }
  const buildEffective = () => {
    const engineIdAfter = engineSessionIdFor(dataDir, hostSessionId);
    if (skipIfRotated && engineIdAfter !== engineIdBefore) {
      debug?.("writeTurn skipped: already-committed turn will not be re-uploaded into 410-rotated session");
      return null;
    }
    const rotated = engineIdAfter !== sessionIdFor(hostSessionId);
    return rotated
      ? messages.map((m) => {
        if (m?.role !== "compaction") return m;
        if (!m.content && !m.attachments?.length) return m;
        const { attachments: _attachments, ...rest } = m;
        return { ...rest, content: "" };
      })
      : messages;
  };
  let effectiveMessages = buildEffective();
  if (!effectiveMessages) return 0;
  const addOpts = {
    hostSessionId,
    dataDir,
    automatic: true,
    stillCurrent,
    signal,
    debug,
    expectedPrivacyGen,
    expectedConnKey,
    onBatchCommitted,
    onPersistenceFailure,
  };
  let written;
  try {
    written = await addMessages(client, { ...addOpts, messages: effectiveMessages, throwOnInitialGone: true });
  } catch (error) {
    if (serviceFailure(error) !== "gone") throw error;
    if (stillCurrent?.() === false || !authStillValid(dataDir, hostSessionId, { expectedPrivacyGen, expectedConnKey })) {
      debug?.("writeTurn aborted: upload/privacy generation changed before 410 recovery");
      return 0;
    }
    await ensureSessionDetail(client, { hostSessionId, dataDir, cwd, memory, signal, debug, forceOpen: true });
    effectiveMessages = buildEffective();
    if (!effectiveMessages) return 0;
    written = await addMessages(client, { ...addOpts, messages: effectiveMessages });
  }
  if (written > 0 && config && stillCurrent?.() !== false && !signal?.aborted && authStillValid(dataDir, hostSessionId, { expectedPrivacyGen, expectedConnKey })) {
    const engineStatus = readStateDetail(dataDir, hostSessionId).state?.engineStatus ?? null;
    await maybeConsolidate(client, config, { mode: "capture", engineStatus, debug, signal });
    if (scheduleIdleTimer) {
      scheduleIdleConsolidation(client, config, { engineStatus, debug });
    }
  }
  return written;
}

/**
 * Shared by turn capture and full-history sync. Re-checks upload & privacy
 * generation before EVERY batch, invokes `onBatchCommitted(start, end)` after
 * each committed batch, and stops batching immediately if persisting the batch
 * frontier fails (`mutateState` returns `!ok` or `onBatchCommitted` returns `false`).
 */
export async function addMessages(
  client,
  {
    automatic = false,
    stillCurrent,
    replayingHistory = false,
    allowDeferredUpload = false,
    expectedSessionId,
    hostSessionId,
    dataDir,
    messages,
    signal,
    debug,
    expectedPrivacyGen,
    expectedConnKey,
    onRemoteCommit,
    onRemoteUncertain,
    onBatchCommitted,
    onPersistenceFailure,
    throwOnInitialGone = false,
  },
) {
  const id = engineSessionIdFor(dataDir, hostSessionId);
  if (expectedSessionId && expectedSessionId !== id) throw sessionConflict("destination_changed", "The session changed. Review its history again.");
  let committed = 0;
  for (let start = 0; start < messages.length; start += ADD_MAX_MESSAGES) {
    if (stillCurrent?.() === false || !authStillValid(dataDir, hostSessionId, { expectedPrivacyGen, expectedConnKey, allowDeferredUpload })) {
      debug?.(`add aborted before batch offset=${start}: upload/privacy generation changed`);
      break;
    }
    const binding = readState(dataDir, hostSessionId);
    if (binding.destination === "personal" && !binding.personalConfirmed) {
      throw sessionConflict("conflict", "personal session destination is unconfirmed");
    }
    if ((binding.engineSessionId ?? sessionIdFor(hostSessionId)) !== id) break;
    const projectId = expectedProjectId(binding);
    const end = Math.min(messages.length, start + ADD_MAX_MESSAGES);
    const batch = messages.slice(start, end);
    let observed = false;
    try {
      const saved = await client.add({
        session_id: id,
        ...(projectId ? { project_id: projectId } : {}),
        messages: batch,
        end_of_session: false,
      }, signal);
      observed = automatic && saved?.session_id === id && Number.isSafeInteger(saved.last_seq) && saved.last_seq > 0;
    } catch (error) {
      if ((replayingHistory || (throwOnInitialGone && start === 0 && committed === 0)) && serviceFailure(error) === "gone") throw error;
      const status = error?.status;
      // Only treat structured engine 4xx/500/503 JSON rejections (with a real
      // error code) or pre-send CONNECTION_CHANGED as confirmed non-commits.
      // Network drops, timeouts, 502/504, non-JSON proxy 503s, and post-send
      // CONNECTION_CHANGED have uncertain remote commit outcomes.
      const confirmedRejection = Number.isInteger(status)
        && status >= 400
        && status !== 502
        && status !== 504
        && Boolean(error?.code);
      const preSendSwitch = error?.code === "CONNECTION_CHANGED" && !error?.afterSend;
      if (!confirmedRejection && !preSendSwitch) {
        onRemoteUncertain?.();
      }
      debug?.(`add failed at offset ${start}: ${error.message}`);
      break;
    }
    committed += batch.length;
    onRemoteCommit?.(batch.length);
    if (stillCurrent?.() === false) break;
    const wroteSave = mutateState(dataDir, hostSessionId, (cur) => {
      if (!authorized(cur, expectedPrivacyGen, expectedConnKey, { allowDeferredUpload })) return null;
      if ((cur.engineSessionId ?? sessionIdFor(hostSessionId)) !== id) return null;
      return {
        ...cur,
        ...(allowDeferredUpload ? { upload: true } : {}),
        wrote: true,
        writeRevision: (cur.writeRevision ?? 0) + 1,
        hasEngineTurns: true,
        ...(observed ? { captured: true } : {}),
      };
    });
    if (!wroteSave.ok) {
      debug?.(`add stopped after batch offset=${start}: failed to persist wrote flag`);
      onPersistenceFailure?.("wrote_flag");
      break;
    }
    if (!wroteSave.written) break;
    if (typeof onBatchCommitted === "function") {
      const keepGoing = onBatchCommitted(start, end);
      if (keepGoing === false) {
        debug?.(`add stopped after batch offset=${start}: batch commit handler requested stop`);
        break;
      }
    }
  }
  return committed;
}

/**
 * End the session: closes it and queues its extraction of what it received
 * since the last end.
 */
export async function seal(client, options) {
  return Boolean(await sealDetail(client, options));
}

// The import worker also needs the extraction task ID for its batch.
export async function sealDetail(client, { hostSessionId, dataDir, signal, debug = () => {}, stillCurrent }) {
  const state = readState(dataDir, hostSessionId);
  if (!state.wrote || stillCurrent?.(state) === false) {
    debug("nothing written since the last seal; nothing to seal");
    return false;
  }
  const id = state.engineSessionId ?? sessionIdFor(hostSessionId);
  const projectId = expectedProjectId(state);
  const data = await client.add({
    session_id: id,
    ...(projectId ? { project_id: projectId } : {}),
    messages: [],
    end_of_session: true,
  }, signal);
  // A delayed response must not consume a newer turn's pending seal.
  mutateState(dataDir, hostSessionId, cur =>
    cur.writeRevision === state.writeRevision && cur.engineSessionId === state.engineSessionId &&
    cur.connKey === state.connKey && cur.privacyGen === state.privacyGen && stillCurrent?.(cur) !== false
      ? { ...cur, wrote: false } : null);
  debug(`sealed ${id}: task ${data?.task_id ?? "none"}`);
  return data ?? {};
}

/** Only an explicit 404 or a confirmed personal session permits a personal lock. */
export async function lockPersonal(client, hostSessionId, config, signal, expectedGen, floor = null, retainedId = null, { replayingHistory = false } = {}) {
  const key = connectionKey(config);
  const binding = () => {
    const cur = readState(config.dataDir, hostSessionId);
    return sessionBinding(cur, key) === "rotate" ? cur : applyConnectionScope(cur, key).state;
  };
  const engineId = (state) => retainedId ?? state.engineSessionId ?? sessionIdFor(hostSessionId);
  const probe = async (id) => {
    try {
      const found = await client.getSession(id, signal);
      if (found?.project_id === undefined) throw new Error("the engine did not confirm this session's destination");
      return found;
    } catch (error) {
      if (serviceFailure(error) !== "missing") throw error;
      return null;
    }
  };
  const before = binding();
  let session = await probe(engineId(before));
  if (!session) {
    // Re-probe if a concurrent open/sync updated session state while our 404 was in flight.
    const current = binding();
    if (
      engineId(current) !== engineId(before)
      || (current.project?.id && current.project.id !== before.project?.id)
      || (current.wrote && !before.wrote)
    ) {
      session = await probe(engineId(current));
    }
  }
  if (session && session.project_id !== null) {
    if (typeof session.project_id !== "string" || !session.project_id) throw new Error("the engine did not confirm this session's destination");
    return `EverOS: this session is already bound to project ${session.project_id} and cannot switch in place. Start a new session and run ${COMMAND_PREFIX}personal, or forget this session in the EverOS Console first.`;
  }
  if (replayingHistory && engineId(before) !== sessionIdFor(hostSessionId)) {
    throw sessionConflict("replaced", "The original session has been deleted.");
  }
  const saved = mutateState(config.dataDir, hostSessionId, (state) => {
    if (expectedGen !== undefined && (state.privacyGen ?? 0) !== expectedGen) return null;
    const scoped = sessionBinding(state, key) === "rotate"
      ? { ...state, targetPaused: undefined, connKey: key }
      : applyConnectionScope(state, key).state;
    if (retainedId && (!state.upload || (scoped.engineSessionId && scoped.engineSessionId !== retainedId))) return null;
    const nextGen = (state.privacyGen ?? 0) + 1;
    const next = {
      ...scoped,
      ...(retainedId && { engineSessionId: retainedId, connKey: key }),
      privacyGen: nextGen,
      destination: "personal",
      project: null,
      personalConfirmed: session?.project_id === null,
    };
    if (floor) next.privacyFloor = { ...floor, privacyGen: nextGen };
    else delete next.privacyFloor;
    delete next.boundProject;
    delete next.live;
    delete next.liveShown;
    return next;
  });
  if (!saved.ok) return "EverOS: could not persist this session's settings. The requested settings were not saved; check the plugin data directory and retry.";
  return saved.written ? null : "EverOS: destination change cancelled because upload state changed.";
}

// A frozen personal import reuses its existing ID. It must not re-resolve
// directory anchors or rotate to another ID on a destination conflict.
export async function openPersonalReplay(client, id, sourceHost, memory, signal, debug) {
  const body = { id, project_id: null, agent: { name: sourceHost } };
  if (memory === "agent_memory") body.mode = "work";
  const session = await openOrVerifyMode(client, body, signal, debug);
  if (session?.project_id !== null || (session.id !== undefined && session.id !== id)) {
    throw new Error("the engine did not confirm a personal destination");
  }
  return session.last_seq ?? 0;
}
