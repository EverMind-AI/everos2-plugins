import { automaticDestination, workspaceLocation } from "../memory/session.js";
import { recordingEnabled } from "../memory/session-policy.js";
import { gitOutput } from "#everos/git";
import { ACTIVITY_MAX_PATHS, AGENT_NAME, GIT_TIMEOUT_MS } from "../../ports/constants.js";
import { readState, engineSessionIdFor, mutateState, sessionIdFor, updateState } from "#everos/session-store";

/**
 * What a session is working on right now, told to its project's collab after
 * every turn (`POST /collab/projects/{id}/activity`): its agent, its branch and
 * the files it changed against where the branch started. Never send a prompt
 * or a cached prompt excerpt as activity. The engine answers with the live
 * sessions that change the same files and, while the session holds no board
 * task, the tasks it looks like it works on; both are kept in the session's
 * state for the next recall to tell the agent (`render.js` `renderLive`).
 * Ending the session ends its activity (`/activity/end`); one that never
 * says so counts as ended after thirty minutes without a turn.
 *
 * Everything here is advice: nothing is locked, and a failure costs only the
 * advice. Only a session that is in a project reports (its turns went there),
 * and only while upload is on.
 */

const defaultGit = (args, cwd) => gitOutput(args, cwd, { timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });

/**
 * The checkout's branch, the commit it started from (where it leaves its
 * upstream or the remote's default branch, else HEAD), and the files changed
 * since then, committed or not, untracked included. Null outside a git
 * checkout.
 */
export function gitWork(cwd, git = defaultGit) {
  const head = git(["rev-parse", "HEAD"], cwd);
  if (!head) return null;
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  let base = null;
  for (const ref of ["@{upstream}", "origin/HEAD", "origin/main", "origin/master"]) {
    base = git(["merge-base", "HEAD", ref], cwd);
    if (base) break;
  }
  base ??= head;
  const lines = (out) => (out ? out.split("\n").map((s) => s.trim()).filter(Boolean) : []);
  const paths = [...new Set([
    ...lines(git(["diff", "--name-only", base], cwd)),
    ...lines(git(["ls-files", "--others", "--exclude-standard"], cwd)),
  ])].sort().slice(0, ACTIVITY_MAX_PATHS);
  return { branch: branch && branch !== "HEAD" ? branch : null, base_sha: base, paths };
}

/**
 * Report the session's activity, keep what the engine answers for the next
 * recall, and return it (null when nothing was reported).
 */
export async function reportActivity(client, { hostSessionId, dataDir, cwd, signal, debug, git, guard, stillCurrent }) {
  const state = readState(dataDir, hostSessionId);
  if (state.destination === "personal") {
    if (state.live || state.liveShown) updateState(dataDir, hostSessionId, { live: undefined, liveShown: undefined });
    return null;
  }
  const projectId = state.project?.id;
  const session = state.engineSessionId || sessionIdFor(hostSessionId);
  const current = candidate =>
    stillCurrent?.() !== false && !signal?.aborted && recordingEnabled(candidate) && !candidate.targetPaused &&
    candidate.destination !== "personal" && candidate.project?.id === projectId &&
    (candidate.engineSessionId || sessionIdFor(hostSessionId)) === session &&
    (candidate.privacyGen ?? 0) === (guard?.privacyGen ?? state.privacyGen ?? 0) &&
    candidate.connKey === (guard?.connKey ?? state.connKey);
  if (!projectId || !current(state)) return null;
  const me = await client.me(signal, { assistantScope: true, anchors: true, sessionId: session }).catch(() => null);
  if (!me) return null;
  const allowed = await automaticDestination(client, { hostSessionId, dataDir, cwd, me, signal }).catch(() => null);
  if (signal?.aborted || (!allowed?.unrestricted && allowed?.project?.id !== projectId)) return null;
  // Project membership authorizes the session, but only a fresh anchor
  // match authorizes publishing metadata from the current checkout.
  const checkout = await workspaceLocation(client, { cwd, me, signal }).catch(() => null);
  const work = (!checkout?.localOnly && checkout?.project?.id === projectId ? gitWork(cwd, git) : null)
    ?? { branch: null, base_sha: null, paths: [] };
  // Re-check upload/destination right before sending so a concurrent /everos:off
  // or /everos:personal during gitWork never leaks branch/paths.
  if (!current(readState(dataDir, hostSessionId))) return null;
  let out;
  try {
    out = await client.reportActivity(projectId, { session, agent: AGENT_NAME, ...work }, signal);
  } catch (error) {
    debug?.(`activity report failed: ${error.message}`);
    return null;
  }
  const others = (out?.overlaps ?? []).filter((o) => o.session !== session);
  const candidates = out?.task ? [] : out?.candidates ?? [];
  // A reply for the previous destination must not appear in a later recall.
  const stored = mutateState(dataDir, hostSessionId, fresh => {
    if (!current(fresh)) return null;
    return { ...fresh, live: { project: projectId, session, overlaps: others, candidates, holds: out?.task?.name ?? null } };
  });
  if (!stored.written) return null;
  debug?.(`activity: ${work.paths.length} paths, ${others.length} overlaps, ${candidates.length} candidates`);
  return out;
}

/** The session is over: its activity ends now rather than after thirty minutes. */
export async function endActivity(client, { hostSessionId, dataDir, signal, debug, stillCurrent }) {
  const state = readState(dataDir, hostSessionId);
  if (stillCurrent?.(state) === false) return false;
  if (state.destination === "personal") {
    if (state.live || state.liveShown) updateState(dataDir, hostSessionId, { live: undefined, liveShown: undefined });
    return false;
  }
  const projectId = state.project?.id;
  if (!projectId) return false;
  try {
    await client.endActivity(projectId, engineSessionIdFor(dataDir, hostSessionId), signal);
    return true;
  } catch (error) {
    debug(`activity end failed: ${error.message}`);
    return false;
  }
}
