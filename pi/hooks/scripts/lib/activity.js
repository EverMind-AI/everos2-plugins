import { execFileSync } from "node:child_process";
import { ACTIVITY_MAX_PATHS, AGENT_NAME, GIT_TIMEOUT_MS, INTENT_MAX_CHARS } from "./constants.js";
import { shouldRecall, stripHostWrappers } from "./query.js";
import { readState, engineSessionIdFor, updateState } from "./state.js";

/**
 * What a session is working on right now, told to its project's collab after
 * every turn (`POST /collab/projects/{id}/activity`): its agent, its branch and
 * the files it changed against where the branch started, and what it was asked
 * (its first request, kept for the session). The engine answers with the live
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

/** Run a git subcommand, returning trimmed stdout or null. Never throws. */
function defaultGit(args, cwd) {
  try {
    const out = execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 4 * 1024 * 1024,
    });
    const trimmed = out.trim();
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}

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

/** What a session is about: its first request worth searching for, on one line. */
export function intentOf(prompt) {
  const text = stripHostWrappers(String(prompt ?? ""))
    .replace(/evr-inv-[a-z2-7]+/gi, "[redacted-invite-code]")
    .replace(/\bevk_[A-Za-z0-9_-]{8,}\b/g, "[redacted-api-key]")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text === "[redacted-invite-code]" || text === "[redacted-api-key]" || !shouldRecall(text)) return null;
  return text.slice(0, INTENT_MAX_CHARS);
}

/**
 * Report the session's activity, keep what the engine answers for the next
 * recall, and return it (null when nothing was reported).
 */
export async function reportActivity(client, { hostSessionId, dataDir, cwd, prompt, signal, debug, git }) {
  const state = readState(dataDir, hostSessionId);
  if (state.destination === "personal") {
    if (state.live || state.liveShown) updateState(dataDir, hostSessionId, { live: undefined, liveShown: undefined });
    return null;
  }
  const projectId = state.project?.id;
  if (!projectId || !state.upload) return null;
  const intent = state.intent ?? intentOf(prompt);
  if (intent && !state.intent) updateState(dataDir, hostSessionId, { intent });
  const work = gitWork(cwd, git) ?? { branch: null, base_sha: null, paths: [] };
  // Re-check upload/destination right before sending so a concurrent /everos:off
  // or /everos:personal during gitWork never leaks branch/paths/intent.
  const fresh = readState(dataDir, hostSessionId);
  if (!fresh.upload || fresh.destination === "personal" || !fresh.project?.id) return null;
  const session = engineSessionIdFor(dataDir, hostSessionId);
  let out;
  try {
    out = await client.reportActivity(projectId, { session, agent: AGENT_NAME, intent, ...work }, signal);
  } catch (error) {
    debug(`activity report failed: ${error.message}`);
    return null;
  }
  const others = (out?.overlaps ?? []).filter((o) => o.session !== session);
  const candidates = out?.task ? [] : out?.candidates ?? [];
  updateState(dataDir, hostSessionId, {
    live: { project: projectId, session, overlaps: others, candidates, holds: out?.task?.name ?? null },
  });
  debug(`activity: ${work.paths.length} paths, ${others.length} overlaps, ${candidates.length} candidates`);
  return out;
}

/** The session is over: its activity ends now rather than after thirty minutes. */
export async function endActivity(client, { hostSessionId, dataDir, signal, debug }) {
  const state = readState(dataDir, hostSessionId);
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
