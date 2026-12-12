import { parseCommand, runCommand } from "./commands.js";
import { isConnected } from "./config.js";
import { createClient, deadline, describeError } from "./everos.js";
import { shouldRecall, buildQuery } from "./query.js";
import { render, renderLive, summaryLine } from "./render.js";
import { PROFILE_EVERY_RECALLS, SEARCH_LIMIT } from "./constants.js";
import { claimWarning, readState, engineSessionIdFor, updateState } from "./state.js";
import { ensureSession } from "./session.js";

/**
 * The search, handed to this session: the engine records which memories the
 * session was given (`caller_session_id`), so what its agent says back is known
 * for an echo, not new evidence. Its session id is the one capture writes to.
 */
export function searchBody(prompt, hostSessionId, dataDir, project) {
  const body = { query: buildQuery(prompt), top_k: SEARCH_LIMIT, track: "work" };
  if (hostSessionId) body.caller_session_id = engineSessionIdFor(dataDir, hostSessionId);
  if (project?.id) body.project_id = project.id;
  return body;
}

/**
 * UserPromptSubmit: search the memories this key may see and inject the best,
 * with what its projects' collab holds (items, document passages, tasks) from
 * the unified `items` list, as `additionalContext`. On the first recall of a
 * session and every PROFILE_EVERY_RECALLS after it, the caller's profile is
 * fetched concurrently via `GET /memories?type=profile`.
 *
 * One of the plugin's commands is answered here instead, and goes no further
 * (commands.js); with upload off for the session, nothing is searched: the
 * prompt would leave the machine as the query.
 */
export async function recall(input, { config, debug }) {
  const prompt = input.prompt ?? "";
  const sessionId = input.session_id ?? "unknown";
  const command = parseCommand(prompt);
  // A refused destination change must leave even the local cache untouched.
  if (input.transcript_path && !["personal", "sync"].includes(command?.name)) {
    updateState(config.dataDir, sessionId, { transcriptPath: input.transcript_path });
  }
  if (command) return runCommand(command, input, { config, debug });
  const state = readState(config.dataDir, sessionId);
  if (state.destination === "personal" && (state.live || state.liveShown)) {
    updateState(config.dataDir, sessionId, { live: undefined, liveShown: undefined });
  }
  if (!state.upload) {
    debug("upload is off for this session; not searched");
    return undefined;
  }
  if (!isConnected(config)) return undefined; // SessionStart has said so
  if (/evr-inv-[a-z2-7]+/i.test(prompt)) {
    debug("skipped: prompt contains an invite code");
    return undefined;
  }
  if (!shouldRecall(prompt)) {
    debug("skipped: slash command or below the token floor");
    return undefined;
  }

  const { recalls } = readState(config.dataDir, sessionId);
  updateState(config.dataDir, sessionId, { recalls: recalls + 1 });
  const wantProfile = recalls % PROFILE_EVERY_RECALLS === 0;

  const client = createClient(config);
  const signal = deadline(config.recallTimeoutMs);
  let project = state.destination === "project" ? state.boundProject : undefined;
  let identityReady = false;
  try {
    // Establish identity without a message payload or wrote flag: injection
    // tracking needs it, but a session that received nothing must not be sealed.
    await ensureSession(client, { hostSessionId: sessionId, dataDir: config.dataDir, cwd: input.cwd ?? process.cwd(), signal, debug });
    project = readState(config.dataDir, sessionId).project;
    identityReady = project !== undefined;
  } catch (error) {
    debug(`recall session identity failed: ${error.message}`);
    if (state.destination === "auto") updateState(config.dataDir, sessionId, { project: undefined });
  }
  // Re-check upload state right before sending the query in case /everos:off
  // completed while ensureSession was in flight.
  const latestState = readState(config.dataDir, sessionId);
  if (!latestState.upload) return undefined;
  if (latestState.destination === "personal") project = null;
  let failure = null;
  // A conflicting/unverified id could make the engine infer a project even
  // when project_id is omitted. Degrade to a search without caller identity.
  const searchPromise = client.search(searchBody(prompt, identityReady ? input.session_id : null, config.dataDir, project), signal).catch((error) => {
    failure = error;
    debug(`search failed: ${error.message}`);
    return null;
  });
  const profilePromise = wantProfile
    ? client.getProfile(signal).catch((error) => {
        debug(`profile fetch failed: ${error.message}`);
        return null;
      })
    : Promise.resolve(null);
  const [found, profile] = await Promise.all([searchPromise, profilePromise]);

  if (found === null) {
    return claimWarning(config.dataDir, sessionId)
      ? { systemMessage: `EverOS at ${config.url} ${describeError(failure)} — this prompt goes without memories.` }
      : undefined;
  }
  if (found.meta?.degraded?.length) debug(`degraded routes: ${found.meta.degraded.join(", ")}`);

  const ownSession = input.session_id ? engineSessionIdFor(config.dataDir, input.session_id) : null;
  const rendered = render(found.items, profile ?? null, { self: config.subject, ownSession });
  // the team's live work as the last turn's activity report found it, told
  // once per change (activity.js)
  const { live, liveShown } = readState(config.dataDir, sessionId);
  const liveBlock = state.destination === "personal" ? null : renderLive(live);
  const freshLive = liveBlock && liveBlock.key !== liveShown ? liveBlock : null;
  if (freshLive) updateState(config.dataDir, sessionId, { liveShown: freshLive.key });
  if (!rendered && !freshLive) {
    debug("no hits");
    return config.verbose ? { systemMessage: "EverOS: no relevant memory" } : undefined;
  }
  const blocks = [rendered?.block, freshLive?.block].filter(Boolean);
  const summary = [rendered ? summaryLine(rendered.counts) : null, freshLive ? "EverOS: live work of the team" : null].filter(Boolean).join(" · ");
  return { additionalContext: blocks.join("\n"), systemMessage: summary || undefined };
}
