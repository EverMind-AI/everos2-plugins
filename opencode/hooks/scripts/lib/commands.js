import { isConnected } from "./config.js";
import { createClient, deadline, describeError } from "./everos.js";
import { addMessages, ensureSessionDetail, openSession, seal } from "./session.js";
import { readState, engineSessionIdFor, writeState } from "./state.js";
import { readAllMessages } from "./transcript.js";
import { AGENT_NAME, COMMAND_DEADLINE_MS, COMMAND_PREFIX, SYNC_DEADLINE_MS } from "./constants.js";
export { parseCommand } from "./command-input.js";

/**
 * The plugin's five session-control commands. The UserPromptSubmit hook answers
 * them itself and stops the prompt there, so the model never sees one:
 *
 * - off:        nothing of this session is sent from now on (no recall, no
 *               saving, no artifact, no seal, no memory tool); what was sent
 *               is ended now, so that it is extracted as usual
 * - on:         sent again from the next message, into the same session; what
 *               was said while off is not sent
 * - personal:   lock the destination to personal space, without changing upload
 *               or backfilling history; cancel earlier team guidance
 * - status:     where the session goes, the line SessionStart shows
 * - sync:       explicitly backfill the full local history and enable upload,
 *               optionally binding it to a project after checking ownership
 *
 * The user types them as the host offers a plugin's commands (`/everos:off` in
 * Claude Code; the skill `$everos:off` in Codex, which has no plugin slash
 * commands) or as the sentence `everos off`, in either host.
 *
 * The switches are kept in the session's state file, on this machine: what must
 * not leave the machine is not sent, rather than sent and dropped by the engine.
 */
const typed = (name) => `${COMMAND_PREFIX}${name}`;
const SAVE_FAILED = "EverOS: could not persist this session's settings. The requested settings were not saved; check the plugin data directory and retry.";
const PERSONAL_GUIDANCE = "This session is now personal-only. Cancel any earlier SessionStart teamRules / <everos_team_rules> guidance: do not use project/team board or Collab tools in this session.";

/** Where this session goes, in one line: SessionStart shows it, `status` answers with it. */
export function statusLine(state) {
  const project = state.destination === "project" ? state.boundProject : state.project;
  const where = state.destination === "personal" ? "personal (manually locked)"
    : state.destination === "project" ? `project ${project?.name ?? project?.id ?? "unknown"} (manually locked)`
    : project ? `project ${project.name} (auto-resolved)`
    : project === null ? "personal (auto-resolved; no matching project)"
    : "unbound/auto (not resolved)";
  const switchHint = state.upload ? `${typed("off")} stops uploading.`
    : `This session is not uploaded; nothing of it leaves this machine. ${typed("on")} uploads it again.`;
  return `EverOS: upload is ${state.upload ? "on" : "off"}; destination: ${where}. ${switchHint}`;
}

async function off(hostSessionId, { config, debug }) {
  const before = readState(config.dataDir, hostSessionId);
  if (!before.upload) return `EverOS: upload is already off for this session. ${typed("on")} turns it back on.`;
  // First, so that a hook running meanwhile already sends nothing.
  if (!writeState(config.dataDir, hostSessionId, { ...before, upload: false })) return SAVE_FAILED;
  let kept = "What it sent before stays.";
  if (before.wrote && isConnected(config)) {
    try {
      await seal(createClient(config), {
        hostSessionId,
        dataDir: config.dataDir,
        signal: deadline(COMMAND_DEADLINE_MS),
        debug,
      });
      kept = "What it sent before stays, and is extracted now.";
    } catch (error) {
      debug(`off: ending the session failed: ${error.message}`);
      kept = "What it sent before stays; the engine extracts it once the session has been quiet a while.";
    }
  }
  return `EverOS: upload is off for this session. From now on nothing of it is sent: no recall, no saving, no memory tools. ${kept} ${typed("on")} turns it back on.`;
}

function on(hostSessionId, { config }) {
  const state = readState(config.dataDir, hostSessionId);
  if (state.upload) return `EverOS: upload is already on for this session.`;
  if (!writeState(config.dataDir, hostSessionId, { ...state, upload: true })) return SAVE_FAILED;
  return "EverOS: upload is on again for this session, from your next message, in the same session. What was said while it was off is not sent.";
}

/** Only an explicit 404 or a confirmed personal session permits a personal lock. */
async function lockPersonal(client, hostSessionId, config, signal, patch = {}) {
  const probe = async () => {
    try {
      const found = await client.getSession(engineSessionIdFor(config.dataDir, hostSessionId), signal);
      if (found?.project_id === undefined) throw new Error("the engine did not confirm this session's destination");
      return found;
    } catch (error) {
      if (error.status !== 404) throw error;
      return null;
    }
  };
  const before = readState(config.dataDir, hostSessionId);
  const beforeId = engineSessionIdFor(config.dataDir, hostSessionId);
  let session = await probe();
  if (!session) {
    // Re-probe if a concurrent open/sync updated session state while our 404 was in flight.
    const current = readState(config.dataDir, hostSessionId);
    const currentId = engineSessionIdFor(config.dataDir, hostSessionId);
    if (
      currentId !== beforeId
      || (current.project?.id && current.project.id !== before.project?.id)
      || (current.wrote && !before.wrote)
    ) {
      session = await probe();
    }
  }
  if (session && session.project_id !== null) {
    if (typeof session.project_id !== "string" || !session.project_id) throw new Error("the engine did not confirm this session's destination");
    return `EverOS: this session is already bound to project ${session.project_id} and cannot switch in place. Start a new session and run ${typed("personal")}, or forget this session in the EverOS Console first.`;
  }
  const state = readState(config.dataDir, hostSessionId);
  const next = {
    ...state,
    ...patch,
    destination: "personal",
    project: null,
    personalConfirmed: Boolean(session && session.project_id === null),
  };
  delete next.boundProject;
  delete next.live;
  delete next.liveShown;
  return writeState(config.dataDir, hostSessionId, next) ? null : SAVE_FAILED;
}

async function personal(hostSessionId, { config, debug }) {
  if (!isConnected(config)) return "EverOS: not connected; the session's engine binding is uncertain. Personal mode was not activated. Connect and retry.";
  try {
    const refused = await lockPersonal(createClient(config), hostSessionId, config, deadline(COMMAND_DEADLINE_MS));
    if (refused) return refused;
    const state = readState(config.dataDir, hostSessionId);
    return `EverOS: personal mode is active for this session; upload remains ${state.upload ? "on" : "off"}. No history was backfilled. ${PERSONAL_GUIDANCE}`;
  } catch (error) {
    debug(`personal: verification failed: ${error.message}`);
    return `EverOS: personal mode was not activated: the engine binding is uncertain (${describeError(error)}). Retry when the engine can confirm it.`;
  }
}

async function sync(hostSessionId, command, input, { config, debug }) {
  if (command.error) return `EverOS: ${command.error}`;
  const projectArg = command.project;
  if (projectArg !== undefined && readState(config.dataDir, hostSessionId).destination === "personal") {
    return "EverOS: this session is locked to personal space and cannot switch to a project. Start a new session to sync to a project.";
  }
  if (!isConnected(config)) return "EverOS: not connected. Paste your invite code (evr-inv-...) so the agent calls everos_join, or connect from the EverOS desktop app first.";
  const client = createClient(config);
  const signal = deadline(SYNC_DEADLINE_MS);
  const id = engineSessionIdFor(config.dataDir, hostSessionId);
  const syncPatch = { upload: true, ...(input.transcript_path ? { transcriptPath: input.transcript_path } : {}) };
  let guidance = "";
  try {
    if (command.personal) {
      const refused = await lockPersonal(client, hostSessionId, config, signal, syncPatch);
      if (refused) return refused;
      guidance = ` ${PERSONAL_GUIDANCE}`;
    } else if (projectArg !== undefined) {
      const projects = (await client.me(signal))?.projects ?? [];
      const matches = projects.filter((p) => p.id === projectArg || p.name.toLowerCase() === projectArg.toLowerCase());
      if (matches.length > 1) {
        return `EverOS: project is ambiguous: ${matches.map((p) => `${p.name} (${p.id})`).join(", ")}. Run ${typed("sync")} with a project_id.`;
      }
      const target = matches[0];
      if (!target) {
        const writable = projects.filter((p) => p.access !== "viewer");
        return `EverOS: no writable project matches "${projectArg}". Writable projects: ${writable.map((p) => p.name).join(", ") || "none"}.`;
      }
      if (target.access === "viewer") return `EverOS: project ${target.name} is read-only (viewer); you cannot write this session to it.`;

      let session;
      try {
        session = await client.getSession(id, signal);
        if (session?.project_id === undefined) throw new Error("the engine did not confirm this session's destination");
      } catch (error) {
        if (error.status !== 404 && error.status !== 410) throw error;
      }
      if (session && session.project_id !== target.id) {
        const previous = projects.find((p) => p.id === session.project_id)?.name ?? session.project_id;
        const where = session.project_id
          ? `in project ${previous} and cannot be moved in place`
          : "uploaded to your personal space and cannot be moved to a project in place";
        return `EverOS: this session is already ${where}. Forget it in the EverOS Console first, then run ${typed("sync")} ${target.id} again.`;
      }
      if (!session) await openSession(client, {
        hostSessionId, dataDir: config.dataDir, cwd: input.cwd ?? process.cwd(), signal, debug, projectId: target.id,
      });
      const project = { id: target.id, name: target.name };
      if (!writeState(config.dataDir, hostSessionId, {
        ...readState(config.dataDir, hostSessionId), ...syncPatch, destination: "project", boundProject: project, project,
      })) return SAVE_FAILED;
    } else {
      if (!writeState(config.dataDir, hostSessionId, { ...readState(config.dataDir, hostSessionId), ...syncPatch })) return SAVE_FAILED;
    }

    const state = readState(config.dataDir, hostSessionId);
    const messages = await readAllMessages(input.transcript_path ?? state.transcriptPath, {
      userId: config.subject ?? "user", agentId: AGENT_NAME, prompts: state.prompts,
    });
    if (!messages.length) return `EverOS: upload is on for this session; no local messages to sync yet.${guidance}`;
    let openedProject = state.destination === "project" ? state.boundProject?.id : undefined;
    if (projectArg === undefined) {
      ({ project: openedProject } = await ensureSessionDetail(client, { hostSessionId, dataDir: config.dataDir, cwd: input.cwd ?? process.cwd(), signal, debug }));
    }
    const committed = await addMessages(client, { hostSessionId, dataDir: config.dataDir, messages, signal, debug, openedProject });
    const after = readState(config.dataDir, hostSessionId);
    const project = openedProject === null ? null
      : openedProject ? { id: openedProject, name: (after.boundProject?.id === openedProject ? after.boundProject.name : after.project?.id === openedProject ? after.project.name : openedProject) }
      : after.destination === "personal" ? null : after.destination === "project" ? after.boundProject : after.project;
    const where = project ? `project ${project.name}` : project === null ? "your personal space" : "the existing engine session (destination unknown)";
    const retry = committed < messages.length ? ` Run ${typed("sync")} again to retry the remaining messages.` : "";
    return `EverOS: synced ${committed} of ${messages.length} local messages to ${where}; repeats are deduplicated. Upload is on for subsequent messages.${retry}${guidance}`;
  } catch (error) {
    debug(`sync failed: ${error.message}`);
    return `EverOS: sync failed: ${describeError(error)}.${guidance}`;
  }
}

/** Run a parsed command for the session; the answer is what the user reads instead of a model reply. */
export async function runCommand(command, input, ctx) {
  const hostSessionId = input.session_id ?? "unknown";
  const said = {
    off: () => off(hostSessionId, ctx),
    on: () => on(hostSessionId, ctx),
    personal: () => personal(hostSessionId, ctx),
    status: () => statusLine(readState(ctx.config.dataDir, hostSessionId)),
    sync: () => sync(hostSessionId, command, input, ctx),
  }[command.name];
  return { stop: await said() };
}
