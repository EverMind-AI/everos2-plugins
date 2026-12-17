import { webLogin } from "./web-login.js";
import { isConnected } from "./config.js";
import { confirmShared, onboarding } from "./connection.js";
import { syncHistory } from "./sync-history.js";
import { capabilityLine, probeEngineStatus } from "./engine-status.js";
import { createClient, deadline, describeError } from "./everos.js";
import { openSession, seal, wantedWriteMode } from "./session.js";
import {
  applyConnectionScope,
  connectionKey,
  ensureConnectionScope,
  mutateState,
  readStateDetail,
  readState,
  sessionIdFor,
  replaceEngineIdentity,
  updateState,
} from "./state.js";
import { transcriptFloor } from "./transcript.js";
import {
  COMMAND_DEADLINE_MS,
  COMMAND_PREFIX,
  STATE_COMMAND_LOCK_TIMEOUT_MS,
  SYNC_DEADLINE_MS,
} from "./constants.js";

export { parseCommand } from "./command-input.js";

const typed = (name) => `${COMMAND_PREFIX}${name}`;
const SAVE_FAILED = "EverOS: could not persist this session's settings. The requested settings were not saved; check the plugin data directory and retry.";
const PERSONAL_GUIDANCE = "This session is now personal-only. Cancel any earlier SessionStart teamRules / <everos_team_rules> guidance: do not use project/team board or Collab tools in this session.";

/** Where this session goes, in one line: SessionStart shows it, `status` answers with it. */
export function statusLine(state, config) {
  if (config.needsApproval || config.profileError) return onboarding(config);
  const project = state.destination === "project" ? state.boundProject : state.project;
  const where = state.destination === "personal" ? "personal (manually locked)"
    : state.destination === "project" ? `project ${project?.name ?? project?.id ?? "unknown"} (manually locked)`
    : project ? `project ${project.name} (auto-resolved)`
    : project === null ? "personal (auto-resolved; no matching project)"
    : "unbound/auto (not resolved)";
  const switchHint = state.upload ? `${typed("off")} stops uploading.`
    : `This session is not uploaded; nothing of it leaves this machine. ${typed("on")} uploads it again.`;
  const uploadLine = `EverOS: upload is ${state.upload ? "on" : "off"}; destination: ${where}. ${switchHint}`;
  return config ? uploadLine + "\n" + capabilityLine(state.upload ? state : { writeMode: state.writeMode }, config) : uploadLine;
}

async function off(hostSessionId, { config, debug }) {
  // Persist the switch BEFORE acknowledging or sealing so concurrent hooks
  // immediately stop sending. EVERY explicit /off advances `privacyGen` even
  // when already off, so an earlier-started async /sync or /on loses its CAS.
  let wasWrote = false;
  let alreadyOff = false;
  const res = mutateState(
    config.dataDir,
    hostSessionId,
    (cur, meta) => {
      alreadyOff = meta.loadedOk && !cur.upload;
      wasWrote = !alreadyOff && cur.wrote === true;
      const next = {
        ...cur,
        upload: false,
        privacyGen: (cur.privacyGen ?? 0) + 1,
        hadOffGap: true,
      };
      delete next.allowedTurns;
      delete next.allowedTurnsPath;
      delete next.syncIntent;
      return next;
    },
    { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS, allowCorruptReset: true },
  );
  if (!res.ok) {
    return "EverOS: could not save the upload-off switch (session state is busy or unwritable). Please retry.";
  }
  if (alreadyOff) {
    return `EverOS: upload is already off for this session. ${typed("on")} turns it back on.`;
  }
  let kept = "What it sent before stays.";
  if (wasWrote && isConnected(config)) {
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

async function on(hostSessionId, input, { config }) {
  const pre = readStateDetail(config.dataDir, hostSessionId);
  const wasUnreadable = !pre.ok;
  const entryPrivacyGen = pre.ok ? (pre.state.privacyGen ?? 0) : null;
  const transcriptPath = input?.transcript_path ?? (pre.ok ? pre.state.transcriptPath : null);
  const floor = await transcriptFloor(transcriptPath);

  let abortedBySwitch = false;
  const res = mutateState(
    config.dataDir,
    hostSessionId,
    (cur, meta) => {
      if (wasUnreadable) {
        // Another command (e.g. a newer /off) already repaired and persisted valid
        // state while /on was awaiting transcriptFloor: cancel recovery!
        if (meta.loadedOk && !meta.missing) {
          abortedBySwitch = true;
          return null;
        }
      } else if ((cur.privacyGen ?? 0) !== entryPrivacyGen) {
        abortedBySwitch = true;
        return null;
      }
      if (!wasUnreadable && cur.upload) return null;
      const nextGen = (cur.privacyGen ?? 0) + 1;
      const next = {
        ...cur,
        upload: true,
        privacyGen: nextGen,
        // Recovering a corrupt file means historical upload state is unknown:
        // force empty compaction summaries until an explicit /sync clears the gap.
        ...(wasUnreadable ? { hadOffGap: true } : {}),
      };
      if (floor) next.privacyFloor = { ...floor, privacyGen: nextGen };
      else delete next.privacyFloor;
      delete next.allowedTurns;
      delete next.allowedTurnsPath;
      return next;
    },
    { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS, allowCorruptReset: true },
  );
  if (abortedBySwitch) {
    return "EverOS: upload-on cancelled because upload state changed while starting.";
  }
  if (!res.ok) {
    return "EverOS: could not save the upload-on switch (session state is busy or unwritable). Please retry.";
  }
  if (!res.written) return "EverOS: upload is already on for this session.";
  return "EverOS: upload is on again for this session, from your next message, in the same session. What was said while it was off is not sent.";
}

async function status(hostSessionId, { config, debug }) {
  const detail = readStateDetail(config.dataDir, hostSessionId);
  if (!detail.ok) {
    return `EverOS: session state is unreadable; uploading and memory tools are paused for safety. Run ${typed("off")} or ${typed("on")} to reset this session's state.`;
  }
  const current = detail.state;
  if (!current.upload || !isConnected(config)) return statusLine(current, config);
  ensureConnectionScope(config.dataDir, hostSessionId, config);
  const engineStatus = await probeEngineStatus(
    createClient(config),
    config,
    deadline(COMMAND_DEADLINE_MS),
    debug,
  );
  const updated = updateState(config.dataDir, hostSessionId, { engineStatus });
  return statusLine(updated, config);
}

/** Only an explicit 404 or a confirmed personal session permits a personal lock. */
export async function lockPersonal(client, hostSessionId, config, signal, expectedGen) {
  const key = connectionKey(config);
  const binding = () => applyConnectionScope(readState(config.dataDir, hostSessionId), key).state;
  const engineId = (state) => state.engineSessionId ?? sessionIdFor(hostSessionId);
  const probe = async (id) => {
    try {
      const found = await client.getSession(id, signal);
      if (found?.project_id === undefined) throw new Error("the engine did not confirm this session's destination");
      return found;
    } catch (error) {
      if (error.status !== 404) throw error;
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
    return `EverOS: this session is already bound to project ${session.project_id} and cannot switch in place. Start a new session and run ${typed("personal")}, or forget this session in the EverOS Console first.`;
  }
  const saved = mutateState(config.dataDir, hostSessionId, (state) => {
    if (expectedGen !== undefined && (state.privacyGen ?? 0) !== expectedGen) return null;
    const next = {
      ...applyConnectionScope(state, key).state,
      privacyGen: (state.privacyGen ?? 0) + 1,
      destination: "personal",
      project: null,
      personalConfirmed: session?.project_id === null,
    };
    delete next.boundProject;
    delete next.live;
    delete next.liveShown;
    return next;
  });
  if (!saved.ok) return SAVE_FAILED;
  return saved.written ? null : "EverOS: destination change cancelled because upload state changed.";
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
  if (!isConnected(config)) return `EverOS: not connected. ${onboarding(config)}`;
  const preDetail = readStateDetail(config.dataDir, hostSessionId);
  if (!preDetail.ok) {
    return `EverOS: session state is unreadable; could not persist this session's settings. The requested settings were not saved. Run ${typed("on")} or ${typed("off")} first to reset this session's state.`;
  }
  let entryPrivacyGen = preDetail.state.privacyGen ?? 0;
  const connKey = connectionKey(config);
  const client = createClient(config);
  const signal = deadline(SYNC_DEADLINE_MS);
  const active = applyConnectionScope(preDetail.state, connKey).state;
  const id = active.engineSessionId ?? sessionIdFor(hostSessionId);
  const mode = wantedWriteMode(config.memory);
  let engineLastSeq = null;
  let syncGen = null;

  try {
    if (command.personal) {
      const refused = await lockPersonal(client, hostSessionId, config, signal, entryPrivacyGen);
      if (refused) return refused;
      entryPrivacyGen += 1;
    }
    if (projectArg !== undefined) {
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
      // Verify no newer /off or privacy switch landed while waiting on /me and /sessions
      // BEFORE creating a new session on the engine or flipping upload back to true.
      const beforeOpen = readStateDetail(config.dataDir, hostSessionId);
      if (!beforeOpen.ok || (beforeOpen.state.privacyGen ?? 0) !== entryPrivacyGen) {
        return "EverOS: sync cancelled because upload state changed while starting.";
      }
      engineLastSeq = session && Number.isInteger(session.last_seq) ? session.last_seq : 0;
      let opened = session;
      if (!session) {
        opened = await openSession(client, { hostSessionId, dataDir: config.dataDir, cwd: input.cwd ?? process.cwd(), memory: config.memory, projectId: target.id, bindingKey: connKey, signal, debug });
        engineLastSeq = opened.last_seq ?? 0;
      }
      const project = { id: target.id, name: target.name };
      const writeMode = ["auto", "work", "chat"].includes(opened?.mode) ? opened.mode : (mode ?? "auto");
      let abortedBySwitch = false;
      const saved = mutateState(
        config.dataDir,
        hostSessionId,
        (cur) => {
          if ((cur.privacyGen ?? 0) !== entryPrivacyGen) {
            abortedBySwitch = true;
            return null;
          }
          const scoped = applyConnectionScope(cur, connKey).state;
          return {
            ...(opened.id === id ? scoped : replaceEngineIdentity(scoped, opened.id)),
            ...(input.transcript_path ? { transcriptPath: input.transcript_path } : {}),
            destination: "project",
            boundProject: project,
            project,
            writeMode,
            upload: true,
            privacyGen: entryPrivacyGen + 1,
          };
        },
        { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS },
      );
      if (abortedBySwitch) {
        return "EverOS: sync cancelled because upload state changed while starting.";
      }
      if (!saved.ok) {
        return "EverOS: could not save session state during sync (state is busy or unwritable). Please retry.";
      }
      syncGen = saved.state.privacyGen ?? 0;
    } else {
      let abortedBySwitch = false;
      const saved = mutateState(
        config.dataDir,
        hostSessionId,
        (cur) => {
          if ((cur.privacyGen ?? 0) !== entryPrivacyGen) {
            abortedBySwitch = true;
            return null;
          }
          const scoped = applyConnectionScope(cur, connKey).state;
          return { ...scoped, ...(input.transcript_path ? { transcriptPath: input.transcript_path } : {}), upload: true, privacyGen: entryPrivacyGen + 1 };
        },
        { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS },
      );
      if (abortedBySwitch) {
        return "EverOS: sync cancelled because upload state changed while starting.";
      }
      if (!saved.ok) {
        return "EverOS: could not save session state during sync (state is busy or unwritable). Please retry.";
      }
      syncGen = saved.state.privacyGen ?? 0;
    }

    const result = await syncHistory(client, hostSessionId, input, { config, debug }, signal, syncGen, engineLastSeq);
    return command.personal ? result + " " + PERSONAL_GUIDANCE : result;
  } catch (error) {
    debug(`sync failed: ${error.message}`);
    return `EverOS: sync failed: ${describeError(error)}.`;
  }
}

export async function runCommand(command, input, ctx) {
  const hostSessionId = input.session_id ?? "unknown";
  const said = {
    confirm: async () => {
      const { config } = ctx;
      if (config.needsApproval && command.code === config.needsApproval.slice(0, 8)) {
        // A delayed Stop must never auto-save an earlier unconfirmed message.
        // Preserve /off. Only new turns (or explicit sync) cross this boundary.
        const result = mutateState(config.dataDir, hostSessionId, cur => {
          const next = { ...cur, hadOffGap: true, privacyGen: (cur.privacyGen ?? 0) + 1 };
          delete next.privacyFloor;
          delete next.allowedTurns;
          delete next.allowedTurnsPath;
          return next;
        });
        if (!result.ok) return "EverOS: session state unavailable. Memory stays off.";
      }
      return confirmShared(config, command.code);
    },
    web: () => webLogin(command, input, ctx),
    off: () => off(hostSessionId, ctx),
    on: () => on(hostSessionId, input, ctx),
    status: () => status(hostSessionId, ctx),
    personal: () => personal(hostSessionId, ctx),
    sync: () => sync(hostSessionId, command, input, ctx),
  };
  return { stop: await said[command.name]() };
}
