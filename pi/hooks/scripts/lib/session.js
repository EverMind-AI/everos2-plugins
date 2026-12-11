import { normalizeRemote, resolveAnchors } from "./anchors.js";
import { ADD_MAX_MESSAGES, AGENT_NAME } from "./constants.js";
import { EverosError } from "./everos.js";
import { engineSessionIdFor, nextEngineSessionId, readState, sessionIdFor, updateState, writeState } from "./state.js";

/**
 * `POST /sessions` with the anchors, dropping the less specific ones when they
 * match several of the caller's projects (422): the remote names the
 * repository, the path is only where it is checked out. With no anchor left the
 * session is the caller's own, in no project - never a reason to lose the turn.
 */
async function openWithAnchors(client, id, anchors, signal, debug) {
  const tries = [anchors, anchors.slice(0, 1), []].filter((a, i, all) => i === 0 || a.length < all[i - 1].length);
  for (const [i, attempt] of tries.entries()) {
    try {
      return await client.openSession({ id, agent: { name: AGENT_NAME }, anchors: attempt }, signal);
    } catch (error) {
      if (error.status !== 422 || i === tries.length - 1) throw error;
      debug(`anchors ${JSON.stringify(attempt)} refused (${error.message}); trying ${JSON.stringify(tries[i + 1])}`);
    }
  }
  return null; // unreachable: the last attempt either returns or throws
}

/** Keep where the engine put the session, for the status line and the status command. */
function noteProject(dataDir, hostSessionId, projectId) {
  const state = readState(dataDir, hostSessionId);
  const known = state.boundProject ?? state.project;
  if (!writeState(dataDir, hostSessionId, {
    ...state,
    project: projectId === undefined ? undefined
      : projectId ? { id: projectId, name: known?.id === projectId ? known.name : projectId } : null,
    personalConfirmed: state.destination === "personal" && projectId === null,
  })) throw new Error("could not persist the session destination");
}

/** An explicit session binding wins over every directory anchor. */
export async function openSession(client, { hostSessionId, dataDir, cwd, signal, debug, projectId }) {
  const base = sessionIdFor(hostSessionId);
  let id = engineSessionIdFor(dataDir, hostSessionId);
  const { boundProject, destination } = readState(dataDir, hostSessionId);
  const personal = destination === "personal";
  if (personal && projectId) throw new EverosError(409, "conflict", "personal mode cannot open a project session");
  const project = personal ? undefined : projectId ?? (destination === "project" ? boundProject?.id : undefined);
  if (destination === "project" && !project) throw new Error("the locked project is missing; run sync with a project id");
  const saveIdentity = (confirmedPersonal = false) => {
    const current = readState(dataDir, hostSessionId);
    const needId = id !== base;
    const needConfirm = confirmedPersonal && current.destination === "personal" && !current.personalConfirmed;
    if (!needId && !needConfirm) return;
    if (!writeState(dataDir, hostSessionId, {
      ...current,
      ...(needId ? { engineSessionId: id } : {}),
      ...(confirmedPersonal && current.destination === "personal" ? { personalConfirmed: true } : {}),
    })) {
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
    const latest = readState(dataDir, hostSessionId);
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
        ? await client.openSession({ id, agent: { name: AGENT_NAME }, project_id: project }, signal)
        : await openWithAnchors(client, id, personal ? [] : resolveAnchors(cwd), signal, debug);
      checkLatest(session);
      saveIdentity(session?.project_id === null);
      return session;
    } catch (error) {
      // A host id is not proof of destination. This also checks a conflicting
      // replacement after 410, before its identity can be used for any writes.
      const nowPersonal = personal || readState(dataDir, hostSessionId).destination === "personal";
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
export async function ensureSessionDetail(client, { hostSessionId, dataDir, cwd, signal, debug }) {
  const id = engineSessionIdFor(dataDir, hostSessionId);
  let project;
  try {
    const session = await openSession(client, { hostSessionId, dataDir, cwd, signal, debug });
    project = session?.project_id;
    if (readState(dataDir, hostSessionId).destination === "personal" && project !== null) {
      throw new EverosError(409, "conflict", "personal mode requires an engine-confirmed personal session; start a new session or forget this session in Console");
    }
    noteProject(dataDir, hostSessionId, project);
    debug(`session ${id}: project ${project ?? "none"}`);
  } catch (error) {
    if (error.status !== 409 || readState(dataDir, hostSessionId).destination !== "auto") throw error;
    try { project = (await client.getSession(engineSessionIdFor(dataDir, hostSessionId), signal)).project_id; }
    catch (probeError) { debug(`session destination unknown: ${probeError.message}`); }
    if (readState(dataDir, hostSessionId).destination === "personal" && project !== null) {
      throw new EverosError(409, "conflict", "personal mode requires an engine-confirmed personal session; start a new session or forget this session in Console");
    }
    // Unknown is not personal, and must not reuse an earlier cached project.
    noteProject(dataDir, hostSessionId, project);
    debug(`session ${id} exists, opened differently (${error.message}); writing to it`);
  }
  return { id: engineSessionIdFor(dataDir, hostSessionId), project };
}

export async function ensureSession(client, opts) {
  return (await ensureSessionDetail(client, opts)).id;
}

/**
 * The project the host session's engine session is in (null: the caller's
 * own), opening it as `ensureSession` does. A session opened differently before
 * (409) is read back instead: its project is the one its turns go to.
 */
export async function sessionProject(client, { hostSessionId, dataDir, cwd, signal, debug }) {
  try {
    const session = await openSession(client, { hostSessionId, dataDir, cwd, signal, debug });
    noteProject(dataDir, hostSessionId, session?.project_id);
    return session?.project_id;
  } catch (error) {
    if (error.status !== 409 || readState(dataDir, hostSessionId).destination !== "auto") throw error;
    const project = (await client.getSession(engineSessionIdFor(dataDir, hostSessionId), signal)).project_id;
    if (readState(dataDir, hostSessionId).destination === "personal" && project !== null) {
      throw new EverosError(409, "conflict", "personal mode requires an engine-confirmed personal session; start a new session or forget this session in Console");
    }
    noteProject(dataDir, hostSessionId, project);
    return project;
  }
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
export async function whereSessionGoes(client, { hostSessionId, dataDir, cwd, me, signal }) {
  const { boundProject, destination } = readState(dataDir, hostSessionId);
  if (destination === "personal") return null;
  if (destination === "project") return boundProject;
  const named = (id) => (id ? { id, name: me?.projects?.find((p) => p.id === id)?.name ?? id } : null);
  try {
    const session = await client.getSession(engineSessionIdFor(dataDir, hostSessionId), signal);
    return session?.project_id === undefined ? undefined : named(session.project_id);
  } catch (error) {
    if (error.status !== 404) return undefined;
  }
  const anchors = resolveAnchors(cwd);
  const mine = (me?.projects ?? []).filter((p) => p.access !== "viewer");
  if (anchors.length === 0 || mine.length === 0) return null;
  let held;
  try {
    held = await Promise.all(mine.map((p) => client.getProject(p.id, signal)));
  } catch {
    return undefined;
  }
  const hits = (attempt) => {
    const wanted = new Set(attempt.map((a) => spelled(a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1))));
    return held.filter((p) => (p.anchors ?? []).some((a) => wanted.has(spelled(a.kind, a.value))));
  };
  for (const attempt of [anchors, anchors.slice(0, 1)]) {
    const found = hits(attempt);
    if (found.length <= 1) return found[0] ? { id: found[0].id, name: found[0].name } : null;
  }
  return null;
}

/**
 * Post one turn. Every message carries a `message_id` derived from its
 * transcript entry, so a re-fired hook or a retry after a failed batch is an
 * idempotent repeat on the engine. Returns how many messages were committed.
 */
export async function writeTurn(client, { hostSessionId, dataDir, cwd, messages, signal, debug }) {
  const { project: openedProject } = await ensureSessionDetail(client, { hostSessionId, dataDir, cwd, signal, debug });
  return addMessages(client, { hostSessionId, dataDir, messages, signal, debug, openedProject });
}

/** Shared by turn capture and full-history sync, with stable transcript message ids. */
export async function addMessages(client, { hostSessionId, dataDir, messages, signal, debug, openedProject }) {
  const id = engineSessionIdFor(dataDir, hostSessionId);
  let committed = 0;
  for (let start = 0; start < messages.length; start += ADD_MAX_MESSAGES) {
    const latest = readState(dataDir, hostSessionId);
    if (!latest.upload) {
      debug("upload turned off while writing; stopping");
      break;
    }
    const confirmedPersonalTarget = openedProject === null || (openedProject === undefined && latest.personalConfirmed === true);
    if (latest.destination === "personal" && !confirmedPersonalTarget) {
      throw new EverosError(409, "conflict", "session switched to personal mode while writing; refusing to write to a project session");
    }
    const batch = messages.slice(start, start + ADD_MAX_MESSAGES);
    try {
      await client.add({ session_id: id, messages: batch, end_of_session: false }, signal);
    } catch (error) {
      debug(`add failed at offset ${start}: ${error.message}`);
      break; // the next Stop of this turn re-sends everything; what got through is a repeat
    }
    committed += batch.length;
  }
  if (committed > 0) updateState(dataDir, hostSessionId, { wrote: true });
  return committed;
}

/**
 * End the session: closes it and queues its extraction of what it received
 * since the last end. Nothing to end when nothing was written since then (an
 * empty session is not worth a record). Ending twice is an idempotent repeat on
 * the engine (the same task); a later turn reopens the session.
 */
export async function seal(client, { hostSessionId, dataDir, signal, debug }) {
  const state = readState(dataDir, hostSessionId);
  if (!state.wrote) {
    debug("nothing written since the last seal; nothing to seal");
    return false;
  }
  const id = engineSessionIdFor(dataDir, hostSessionId);
  const data = await client.add({ session_id: id, messages: [], end_of_session: true }, signal);
  updateState(dataDir, hostSessionId, { wrote: false });
  debug(`sealed ${id}: task ${data?.task_id ?? "none"}`);
  return true;
}
