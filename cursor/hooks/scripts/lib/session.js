import { normalizeRemote, resolveAnchors } from "./anchors.js";
import { maybeConsolidate, scheduleIdleConsolidation } from "./consolidate.js";
import { ADD_MAX_MESSAGES, AGENT_NAME } from "./constants.js";
import { EverosError } from "./everos.js";
import { applyConnectionScope, engineSessionIdFor, mutateState, nextEngineSessionId, readState, readStateDetail, replaceEngineIdentity, sessionIdFor } from "./state.js";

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
    if (error.status !== 409 || !body.mode) throw error;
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
async function openWithAnchors(client, id, anchors, mode, signal, debug) {
  const tries = [anchors, anchors.slice(0, 1), []].filter((a, i, all) => i === 0 || a.length < all[i - 1].length);
  for (const [i, attempt] of tries.entries()) {
    try {
      const body = { id, agent: { name: AGENT_NAME }, anchors: attempt, ...(mode ? { mode } : {}) };
      return await openOrVerifyMode(client, body, signal, debug);
    } catch (error) {
      if (error.modeReverifyFailed || error.status !== 422 || i === tries.length - 1) throw error;
      debug(`anchors ${JSON.stringify(attempt)} refused (${error.message}); trying ${JSON.stringify(tries[i + 1])}`);
    }
  }
  return null; // unreachable: the last attempt either returns or throws
}

/** Keep where the engine put the session, for the status line and the status command. */
function noteProject(dataDir, hostSessionId, projectId, mode) {
  const saved = mutateState(dataDir, hostSessionId, (state) => {
    const known = state.boundProject ?? state.project;
    return { ...state,
      project: projectId === undefined ? undefined
        : projectId ? { id: projectId, name: known?.id === projectId ? known.name : projectId } : null,
      personalConfirmed: state.destination === "personal" && projectId === null,
      ...(["auto", "chat", "work"].includes(mode) ? { writeMode: mode } : {}),
    };
  });
  if (!saved.ok) throw new Error("could not persist the session destination");
}

/** An explicit session binding wins over every directory anchor. */
export async function openSession(client, { hostSessionId, dataDir, cwd, memory, signal, debug, projectId, bindingKey }) {
  const mode = wantedWriteMode(memory);
  const base = sessionIdFor(hostSessionId);
  // Explicit project sync verifies the target on its own engine before saving
  // the new connection, destination and any replacement id in one state write.
  const currentBinding = () => applyConnectionScope(readState(dataDir, hostSessionId), bindingKey).state;
  const binding = currentBinding();
  let id = binding.engineSessionId ?? base;
  const { boundProject, destination } = binding;
  const personal = destination === "personal";
  if (personal && projectId) throw new EverosError(409, "conflict", "personal mode cannot open a project session");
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
      throw new EverosError(409, "conflict", "personal mode requires an engine-confirmed personal session; start a new session or forget this session in Console");
    }
    return session;
  };
  const checkLatest = (session) => {
    const latest = currentBinding();
    if (personal || latest.destination === "personal") return requirePersonal(session);
    if (!projectId && latest.destination === "project" && latest.boundProject?.id && session?.project_id !== latest.boundProject.id) {
      throw new EverosError(409, "conflict", "session destination changed while opening; refusing to write to a different project");
    }
    return session;
  };
  const cachedAttempt = Number(/-r(\d+)$/.exec(id)?.[1]);
  let attempt = Number.isSafeInteger(cachedAttempt) && cachedAttempt >= 2 && nextEngineSessionId(base, cachedAttempt) === id ? cachedAttempt + 1 : 2;
  for (let probes = 0; ; probes += 1) {
    try {
      const session = project
        ? await openOrVerifyMode(client, { id, agent: { name: AGENT_NAME }, project_id: project, ...(mode ? { mode } : {}) }, signal, debug)
        : await openWithAnchors(client, id, personal ? [] : resolveAnchors(cwd), mode, signal, debug);
      checkLatest(session);
      saveIdentity(session?.project_id === null);
      return session;
    } catch (error) {
      // A host id is not proof of destination. This also checks a conflicting
      // replacement after 410, before its identity can be used for any writes.
      const nowPersonal = personal || currentBinding().destination === "personal";
      if (error.modeReverifyFailed) throw error;
      if (error.status === 409 && nowPersonal) {
        const existing = requirePersonal(await client.getSession(id, signal));
        saveIdentity(true);
        return existing;
      }
      if (error.status === 409) saveIdentity();
      if (error.status !== 410 || probes === 16) throw error;
      id = nextEngineSessionId(base, attempt++);
    }
  }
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
export async function ensureSessionDetail(client, { hostSessionId, dataDir, cwd, memory, signal, debug }) {
  let project;
  let lastSeq = 1;
  try {
    const session = await openSession(client, { hostSessionId, dataDir, cwd, memory, signal, debug });
    project = session?.project_id;
    lastSeq = session?.last_seq ?? 0;
    if (readState(dataDir, hostSessionId).destination === "personal" && project !== null) {
      throw new EverosError(409, "conflict", "personal mode requires an engine-confirmed personal session; start a new session or forget this session in Console");
    }
    noteProject(dataDir, hostSessionId, project, session?.mode);
    debug(`session ${session.id}: project ${project ?? "none"}`);
  } catch (error) {
    if (error.status !== 409 || error.modeReverifyFailed || readState(dataDir, hostSessionId).destination !== "auto") throw error;
    try {
      const existing = await client.getSession(engineSessionIdFor(dataDir, hostSessionId), signal);
      project = existing.project_id;
      lastSeq = existing.last_seq ?? 1;
    }
    catch (probeError) { debug(`session destination unknown: ${probeError.message}`); }
    if (readState(dataDir, hostSessionId).destination === "personal" && project !== null) {
      throw new EverosError(409, "conflict", "personal mode requires an engine-confirmed personal session; start a new session or forget this session in Console");
    }
    // Unknown is not personal, and must not reuse an earlier cached project.
    noteProject(dataDir, hostSessionId, project);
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
 * Which project a first turn lands in is the engine's call (`resolve_project`):
 * its anchors against those of the caller's projects it may add to, with the
 * fallback of `openWithAnchors`. This reads the same anchors (`GET /me`'s
 * projects, `GET /projects/{id}`) and makes the same call.
 * ponytail: mirrors the engine's matching; an engine route that resolves anchors
 * without opening a session would replace it.
 *
 * Returns {id, name}, null (no project), or undefined (the engine could not say).
 */
export async function whereSessionGoes(client, opts) {
  return (await sessionLocation(client, opts)).project;
}

export async function sessionLocation(client, { hostSessionId, dataDir, cwd, me, signal }) {
  const { destination, boundProject, writeMode } = readState(dataDir, hostSessionId);
  if (destination === "personal") return { project: null, writeMode };
  if (destination === "project") return { project: boundProject, writeMode };
  const named = (id) => (id ? { id, name: me?.projects?.find((p) => p.id === id)?.name ?? id } : null);
  try {
    const existing = await client.getSession(engineSessionIdFor(dataDir, hostSessionId), signal);
    const existingMode = ["auto", "chat", "work"].includes(existing.mode) ? existing.mode : writeMode;
    const hasEngineTurns = Number.isInteger(existing.last_seq) && existing.last_seq > 0;
    return { project: existing.project_id === undefined ? undefined : named(existing.project_id), writeMode: existingMode, hasEngineTurns };
  } catch (error) {
    if (error.status !== 404) return { project: undefined, writeMode };
  }
  const anchors = resolveAnchors(cwd);
  const mine = (me?.projects ?? []).filter((p) => p.access !== "viewer");
  if (anchors.length === 0 || mine.length === 0) return { project: null, writeMode };
  let held;
  try {
    held = await Promise.all(mine.map((p) => client.getProject(p.id, signal)));
  } catch {
    return { project: undefined, writeMode };
  }
  const hits = (attempt) => {
    const wanted = new Set(attempt.map((a) => spelled(a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1))));
    return held.filter((p) => (p.anchors ?? []).some((a) => wanted.has(spelled(a.kind, a.value))));
  };
  for (const attempt of [anchors, anchors.slice(0, 1)]) {
    const found = hits(attempt);
    if (found.length <= 1) return { project: found[0] ? { id: found[0].id, name: found[0].name } : null, writeMode };
  }
  return { project: null, writeMode };
}

function authStillValid(dataDir, hostSessionId, { expectedPrivacyGen, expectedConnKey }) {
  const detail = readStateDetail(dataDir, hostSessionId);
  return detail.ok && authorized(detail.state, expectedPrivacyGen, expectedConnKey);
}

function authorized(state, expectedPrivacyGen, expectedConnKey) {
  if (!state.upload) return false;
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
  },
) {
  if (!authStillValid(dataDir, hostSessionId, { expectedPrivacyGen, expectedConnKey })) {
    debug?.("writeTurn aborted: upload/privacy generation changed before openSession");
    return 0;
  }
  if (!sessionOpened) {
    await ensureSession(client, { hostSessionId, dataDir, cwd, memory, signal, debug });
  }
  const rotated = engineSessionIdFor(dataDir, hostSessionId) !== sessionIdFor(hostSessionId);
  const effectiveMessages = rotated
    ? messages.map((m) => (m?.role === "compaction" && m.content ? { ...m, content: "" } : m))
    : messages;
  const written = await addMessages(client, {
    hostSessionId,
    dataDir,
    messages: effectiveMessages,
    signal,
    debug,
    expectedPrivacyGen,
    expectedConnKey,
    onBatchCommitted,
    onPersistenceFailure,
  });
  if (written > 0 && config && authStillValid(dataDir, hostSessionId, { expectedPrivacyGen, expectedConnKey })) {
    const engineStatus = readStateDetail(dataDir, hostSessionId).state?.engineStatus ?? null;
    await maybeConsolidate(client, config, { mode: "capture", engineStatus, debug });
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
    hostSessionId,
    dataDir,
    messages,
    signal,
    debug,
    expectedPrivacyGen,
    expectedConnKey,
    onBatchCommitted,
    onPersistenceFailure,
  },
) {
  const id = engineSessionIdFor(dataDir, hostSessionId);
  let committed = 0;
  for (let start = 0; start < messages.length; start += ADD_MAX_MESSAGES) {
    if (!authStillValid(dataDir, hostSessionId, { expectedPrivacyGen, expectedConnKey })) {
      debug?.(`add aborted before batch offset=${start}: upload/privacy generation changed`);
      break;
    }
    const binding = readState(dataDir, hostSessionId);
    if (binding.destination === "personal" && !binding.personalConfirmed) {
      throw new EverosError(409, "conflict", "personal session destination is unconfirmed");
    }
    if ((binding.engineSessionId ?? sessionIdFor(hostSessionId)) !== id) break;
    const end = Math.min(messages.length, start + ADD_MAX_MESSAGES);
    const batch = messages.slice(start, end);
    try {
      await client.add({ session_id: id, messages: batch, end_of_session: false }, signal);
    } catch (error) {
      debug?.(`add failed at offset ${start}: ${error.message}`);
      break;
    }
    committed += batch.length;
    const wroteSave = mutateState(dataDir, hostSessionId, (cur) => {
      if (!authorized(cur, expectedPrivacyGen, expectedConnKey)) return null;
      if ((cur.engineSessionId ?? sessionIdFor(hostSessionId)) !== id) return null;
      return { ...cur, wrote: true, hasEngineTurns: true };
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
export async function seal(client, { hostSessionId, dataDir, signal, debug }) {
  const state = readState(dataDir, hostSessionId);
  if (!state.wrote) {
    debug("nothing written since the last seal; nothing to seal");
    return false;
  }
  const id = engineSessionIdFor(dataDir, hostSessionId);
  const data = await client.add({ session_id: id, messages: [], end_of_session: true }, signal);
  mutateState(dataDir, hostSessionId, (cur) => ({ ...cur, wrote: false }));
  debug(`sealed ${id}: task ${data?.task_id ?? "none"}`);
  return true;
}
