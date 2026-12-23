import { sessionEvent } from "#everos/host-input";
import { serviceFailure } from "#everos/errors";
import { localStatusReason, sessionBinding, switchHint } from "../memory/session-policy.js";
import { effectiveToolState } from "./tool-access.js";
import { webLogin } from "../onboarding/browser-login.js";
import { isConnected, loadConfig } from "#everos/configuration";
import { confirmShared, onboarding } from "../connection/connect.js";
import { memoryPolicy, verifiedProjects } from "../connection/connection-policy.js";
import { connectionDetails, connectionSummary, displayName, pauseMessage, useChinese } from "../connection/connection-summary.js";
import { applicationNotice } from "../onboarding/pending-join.js";
import { pairingStatus } from "#everos/authorization";
import { resumeApplications } from "../onboarding/claim-credential.js";
import { projectSyncChoices } from "./session-project.js";
import { syncHistory } from "../history/sync-history.js";
import { capabilityLine, probeEngineStatus } from "#everos/capabilities";
import { assistantScope, createClient, deadline, describeError } from "#everos/memory-client";
import { automaticDecision, lockPersonal, seal, sessionLocation } from "../memory/session.js";
import {
  applyConnectionScope,
  connectionKey,
  ensureConnectionScope,
  mutateState,
  readStateDetail,
  sessionIdFor,
  readState,
  updateState,
} from "#everos/session-store";
import { transcriptFloor } from "../../ports/transcript.js";
import {
  COMMAND_DEADLINE_MS,
  COMMAND_PREFIX,
  LOCAL_COMMAND_PREFIX,
  STATE_COMMAND_LOCK_TIMEOUT_MS,
  SYNC_DEADLINE_MS,
} from "../../ports/constants.js";

export { lockPersonal };
export { parseCommand } from "./command-input.js";

const typed = (name) => `${COMMAND_PREFIX}${name}`;
const PERSONAL_GUIDANCE = "This session is now personal-only. Cancel any earlier SessionStart teamRules / <everos_team_rules> guidance: do not use project/team board or Collab tools in this session.";

/** Where this session goes, in one line: SessionStart shows it, `status` answers with it. */
export function statusLine(state, config) {
  if (state.paused) return pausedLine(config);
  if (config.needsApproval || config.profileError) return onboarding(config);
  const project = state.destination === "project" ? state.boundProject : state.project;
  const label = displayName(project, config?.key) || "name unavailable";
  const where = state.destination === "personal" ? "personal (manually locked)"
    : state.destination === "project" ? `project ${label} (manually locked)`
    : project ? `project ${label} (auto-resolved)`
    : project === null ? "personal (auto-resolved; no matching project)"
    : "unbound/auto (not resolved)";
  const switchHint = state.upload ? `${typed("off")} stops uploading.`
    : `This session is not uploaded; nothing of it leaves this machine. ${typed("on")} uploads it again.`;
  const uploadLine = `EverOS: upload is ${state.upload ? "on" : "off"}; destination: ${where}. ${switchHint}`;
  return config ? uploadLine + "\n" + capabilityLine(state.upload ? state : { writeMode: state.writeMode }, config) : uploadLine;
}

function pausedLine(config) {
  return useChinese(config)
    ? "EverOS 已暂停本次对话的自动记忆。你仍可主动查询有权限的内容。说「恢复记录」即可从下一条消息继续，暂停期间的内容不会被保存。"
    : "EverOS: automatic memory is paused for this conversation. You can still ask to read authorized content. Say \u201cresume recording\u201d to continue from the next message. Paused messages stay private.";
}

async function off(hostSessionId, { config, debug }, pauseOnly = false) {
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
      // A pause request cannot weaken a previous full off or unreadable state.
      if (pauseOnly && !meta.loadedOk) return null;
      if (pauseOnly && alreadyOff && !cur.paused) {
        // Preserve full-off (do not downgrade to paused) and preserve any
        // pending `syncIntent` for a later explicit `/sync` retry, while still
        // advancing `privacyGen` so an in-flight deferred-upload `/sync` loses
        // its CAS and stays off.
        const next = { ...cur, privacyGen: (cur.privacyGen ?? 0) + 1 };
        delete next.allowedTurns;
        delete next.allowedTurnsPath;
        return next;
      }
      wasWrote = !alreadyOff && cur.wrote === true;
      const next = {
        ...cur,
        upload: false,
        paused: pauseOnly,
        requestedRead: undefined,
        ...(pauseOnly ? { protectHistory: true } : {}),
        privacyGen: (cur.privacyGen ?? 0) + 1,
        hadOffGap: true,
      };
      delete next.allowedTurns;
      delete next.allowedTurnsPath;
      delete next.syncIntent;
      return next;
    },
    { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS, allowCorruptReset: !pauseOnly },
  );
  if (!res.ok) {
    return "EverOS: could not save the upload-off switch (session state is busy or unwritable). Please retry.";
  }
  if (pauseOnly && res.state.paused) return pausedLine(config);
  if (alreadyOff) {
    return `EverOS: upload is already off for this session. ${typed("on")} turns it back on.`;
  }
  let kept = "What it sent before stays.";
  // The local off switch must work even if the selected identity changed.
  // Never use that new identity to close an earlier subject's session.
  if (wasWrote && isConnected(config) && config.isCurrent?.() !== false &&
      sessionBinding(res.state, connectionKey(config)) !== "pause") {
    try {
      const closed = await seal(createClient(config), {
        hostSessionId,
        dataDir: config.dataDir,
        signal: deadline(COMMAND_DEADLINE_MS),
        debug,
        stillCurrent: current => config.isCurrent?.() !== false && !current.upload &&
          current.privacyGen === res.state.privacyGen && current.connKey === res.state.connKey,
      });
      if (closed) kept = "What it sent before stays, and is extracted now.";
    } catch (error) {
      debug(`off: ending the session failed: ${error.message}`);
      kept = "What it sent before stays; the engine extracts it once the session has been quiet a while.";
    }
  }
  return `EverOS: upload is off for this session. From now on nothing of it is sent: no recall, no saving, no memory tools. ${kept} ${typed("on")} turns it back on.`;
}

async function on(hostSessionId, input, { config }, resumeOnly = false) {
  const pre = readStateDetail(config.dataDir, hostSessionId);
  const wasUnreadable = !pre.ok;
  if (resumeOnly && !pre.state.paused) {
    return pre.ok && pre.state.upload ? "EverOS: automatic recording is not paused locally. Connection permissions still apply."
      : "EverOS: memory is fully off. Only the explicit upload-on command can reset it.";
  }
  const entryPrivacyGen = pre.ok ? (pre.state.privacyGen ?? 0) : null;
  const transcriptPath = sessionEvent(input).transcript ?? (pre.ok ? pre.state.transcriptPath : null);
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
  if (resumeOnly) return useChinese(config)
    ? "EverOS 已解除本次对话的暂停。从下一条消息起，验证权限后才会继续记录。暂停期间的内容不会被保存。"
    : "EverOS: this conversation resumes from your next message, subject to permission checks. No paused messages will be sent.";
  return "EverOS: upload is on again for this session, from your next message, in the same session. What was said while it was off is not sent.";
}

async function status(hostSessionId, { config, debug, env, primary = true, parentSession = null }, cwd) {
  const connKey = connectionKey(config);
  const detail = effectiveToolState(config.dataDir, hostSessionId, { primary, parentSession, connection: connKey });
  if (!detail.ok) {
    return `EverOS: session state is unreadable; uploading and memory tools are paused for safety. Run ${typed("off")} or ${typed("on")} to reset this session's state.`;
  }
  const reason = localStatusReason(detail, connKey);
  if (reason === "target_paused") return switchHint;
  const scopedState = applyConnectionScope(detail.state, connKey).state;
  if (reason) return statusLine(scopedState, config);
  if (primary === false) {
    // Subagent / non-persisted status stays strictly local and read-only:
    // never resume applications, mutate connection scope, or persist state.
    return `${statusLine(scopedState, config)} (subagent/ephemeral session: automatic memory is skipped).`;
  }
  const changes = await resumeApplications({config, env, trigger: "status", signal:deadline(4500)}).catch(() => []);
  if (changes.some(row => row.changed)) config = loadConfig(env);
  const application = applicationNotice(changes, useChinese(config, env));
  if (application) return application;
  const pair = pairingStatus(config, env);
  // Keep the original literal status command useful on remote machines that
  // cannot reach the private selector. Ordinary onboarding shows no commands.
  if (config.needsApproval && !pair) {
    const prefix = LOCAL_COMMAND_PREFIX;
    const hint = useChinese(config, env) ? "仅当选择页无法打开且本人确认要复用时，可发送 " :
      "Only if the chooser is unreachable and you want to reuse this identity, send ";
    return onboarding(config, env) + "\n" + hint + prefix + "confirm " + config.needsApproval.slice(0, 8);
  }
  if (!isConnected(config)) return pair?.next ?? onboarding(config, env);
  const bound = ensureConnectionScope(config.dataDir, hostSessionId, config);
  if (bound.paused) return switchHint;
  if (!bound.ok || !bound.state.upload) return "EverOS: session settings changed. Check status again.";
  // Recheck before every read, including the scope lookup following /me.
  // Turning uploads off while a read is in flight must also cancel its result.
  const isCurrent = () => {
    const latest = readStateDetail(config.dataDir, hostSessionId);
    return latest.ok && latest.state.upload && latest.state.connKey === bound.state.connKey &&
      latest.state.privacyGen === bound.state.privacyGen && (!config.isCurrent || config.isCurrent());
  };
  const client = createClient({ ...config, isCurrent });
  const signal = deadline(COMMAND_DEADLINE_MS);
  const [engineStatus, result] = await Promise.all([
    probeEngineStatus(client, config, signal, debug),
    connectionDetails(config, signal, undefined, client).catch(error => ({ error })),
  ]);
  if (!isCurrent()) return "EverOS: the connection or session settings changed. Check status again.";
  if (result.error) {
    if (pair) return pair.next;
    if (serviceFailure(result.error) === "pending_approval") return "EverOS: waiting for approval. No need to apply again.";
    if (serviceFailure(result.error) === "unauthenticated") return "EverOS: the saved connection is no longer valid. Sign in again to restore access.";
    return "EverOS: unable to verify the connection. Check the service and network. Your settings are unchanged.";
  }
  let updated = updateState(config.dataDir, hostSessionId, { engineStatus });
  if (!updated.upload) return statusLine(updated, config);
  if (updated.awaitingProject && result.scope) {
    const decision = await automaticDecision(client, {
      hostSessionId, cwd: cwd ?? process.cwd(), dataDir: config.dataDir, me: result.me, signal,
    }).catch(() => ({ reason: "scope" }));
    if (!isCurrent()) return "EverOS: the connection or session settings changed. Check status again.";
    if (!decision.destination) return pauseMessage(decision.reason, useChinese(config, env));
    updated = readState(config.dataDir, hostSessionId);
  }
  const sessionProject = updated.destination === "personal" ? null
    : updated.destination === "project" ? updated.boundProject?.id
    : updated.initialProject !== undefined ? updated.initialProject
    : updated.project === null ? null : updated.project?.id;
  const zh = useChinese(config, env);
  const pending = updated.personalCheck !== "verified" && updated.personalCheck;
  let missingOrigin = updated.autoPaused || (updated.destination === "auto" && sessionProject === null &&
    !updated.personalCheck && !updated.autoConfirmed && !updated.hasEngineTurns && !updated.wrote);
  // A cached project pins the original destination, but cannot prove the
  // session still belongs there. Ask the same read-only resolver as capture.
  if (updated.destination === "auto" && sessionProject !== undefined && !pending && !missingOrigin && result.scope) {
    const location = await sessionLocation(client, { hostSessionId, dataDir: config.dataDir, me: result.me, signal });
    if (!isCurrent()) return "EverOS: the connection or session settings changed. Check status again.";
    missingOrigin = location.project === undefined || (location.project?.id ?? null) !== sessionProject;
  }
  const summary = connectionSummary(result.me, result.scope, {
    key: config.key, zh, sessionProject: pending || missingOrigin ? undefined : sessionProject,
  });
  if (missingOrigin) return [summary, pair?.next, pauseMessage("unresolved", zh)].filter(Boolean).join("\n");
  if (pending) {
    const reason = pending === "blocked" ? "former_project" : result.scope?.outside_projects ? "scope" : "outside";
    return [summary, pair?.next, pauseMessage(reason, zh)].filter(Boolean).join("\n");
  }
  // The local switch alone cannot tell whether this session is eligible;
  // omit the active-saving hint when project or outside policy already disables saving.
  const activePolicy = result.scope && sessionProject !== undefined
    ? memoryPolicy(result.scope, verifiedProjects(result.me) ?? [], sessionProject)
    : null;
  const mode = updated.destination === "auto" ? "" : zh ? "本次对话的记录位置由你指定。" : "You chose this conversation’s destination.";
  const local = activePolicy && !activePolicy.canCapture
    ? ""
    : zh ? `本窗口自动记忆正常运行中，可用 ${typed("off")} 暂停本次对话。`
    : `Local upload is on. ${typed("off")} stops uploading.`;
  return [summary, pair?.next, [mode, local].filter(Boolean).join(zh ? "" : " "),
    config.memory === "agent_memory" && capabilityLine(updated, config)].filter(Boolean).join("\n");
}

async function personal(hostSessionId, input, { config, debug }) {
  if (!isConnected(config)) return onboarding(config);
  try {
    const pre = readStateDetail(config.dataDir, hostSessionId);
    const transcriptPath = sessionEvent(input).transcript ?? (pre.ok ? pre.state.transcriptPath : null);
    const floor = await transcriptFloor(transcriptPath);
    const client = createClient(config);
    const signal = deadline(COMMAND_DEADLINE_MS);
    const refused = await lockPersonal(client, hostSessionId, config, signal, undefined, floor);
    if (refused) return refused;
    const scope = readState(config.dataDir, hostSessionId).upload
      ? await assistantScope(client, signal).catch(() => null) : null;
    const state = readState(config.dataDir, hostSessionId);
    if (state.upload && (!scope?.outside_projects || (config.isCurrent && !config.isCurrent()))) {
      const why = scope?.outside_projects === false ? "personal memory outside projects is off" : "the memory settings could not be verified";
      return `EverOS: personal mode is active. Automatic recall and capture are paused because ${why}. No history was backfilled. ${PERSONAL_GUIDANCE}`;
    }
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
    return "EverOS: this session is locked to personal memory and cannot switch to a project. Start a new session in the requested project.";
  }
  if (!isConnected(config)) return onboarding(config);
  const preDetail = readStateDetail(config.dataDir, hostSessionId);
  if (!preDetail.ok) {
    return `EverOS: session state is unreadable; could not persist this session's settings. The requested settings were not saved. Run ${typed("on")} or ${typed("off")} first to reset this session's state.`;
  }
  if (projectArg !== undefined) return projectSyncChoices(projectArg, config);
  const deleted = useChinese(config)
    ? "EverOS：这段会话已删除，已停止同步。要恢复旧内容，请在「导入历史」里重新筛选并确认。"
    : "EverOS: sync failed because this session was deleted. To restore older messages, select them again in Import history and confirm your selection.";
  // Automatic capture can continue in a replacement. A manual sync has no
  // selection proving which part of an old transcript may be restored.
  const retained = preDetail.state.engineSessionId;
  if (!command.personal && retained && retained !== sessionIdFor(hostSessionId)) return deleted;
  const preState = preDetail.state;
  const preWriteRevision = preState.writeRevision ?? 0;
  const allowDeferredUpload = !preState.upload;
  let entryPrivacyGen = preState.privacyGen ?? 0;
  const connKey = connectionKey(config);
  const client = createClient(config);
  const signal = deadline(SYNC_DEADLINE_MS);
  let syncGen = null;
  const rollbackSync = (expectedGen) => {
    if (expectedGen === null) return { ok: true, written: false };
    const runRollback = () => mutateState(
      config.dataDir,
      hostSessionId,
      (cur) => {
        // Never overwrite a concurrent privacy command or a sync that already committed messages.
        if ((cur.privacyGen ?? 0) !== expectedGen) {
          // If a concurrent /pause superseded this 0-commit sync AFTER walSave
          // created a brand-new syncIntent, clean up ONLY that orphaned
          // syncIntent (leaving the newer privacy state intact) so future /on
          // automatic capture is not permanently blocked.
          if (
            (cur.writeRevision ?? 0) === preWriteRevision
            && cur.syncIntent?.createdBySyncGen === expectedGen
            && cur.syncIntent?.ownerPrivacyGen === expectedGen
          ) {
            const next = { ...cur };
            delete next.syncIntent;
            return next;
          }
          return null;
        }
        if ((cur.writeRevision ?? 0) !== preWriteRevision) {
          return null;
        }
        const next = {
          ...cur,
          upload: preState.upload,
          privacyGen: expectedGen + 1,
        };
        if (preState.paused !== undefined) next.paused = preState.paused;
        else delete next.paused;
        if (preState.privacyFloor !== undefined) {
          const floorWasLive = preState.privacyFloor?.privacyGen === (preState.privacyGen ?? 0);
          next.privacyFloor = floorWasLive
            ? { ...preState.privacyFloor, privacyGen: expectedGen + 1 }
            : preState.privacyFloor;
        } else {
          delete next.privacyFloor;
        }
        if (preState.syncIntent !== undefined) next.syncIntent = preState.syncIntent;
        else delete next.syncIntent;
        if (command.personal && preState.destination !== "personal") {
          next.destination = preState.destination;
          for (const key of ["project", "boundProject", "personalConfirmed", "live", "liveShown"]) {
            if (preState[key] !== undefined) next[key] = preState[key];
            else delete next[key];
          }
        }
        if (preState.targetPaused && !cur.targetPaused) {
          next.targetPaused = preState.targetPaused;
          if (preState.connKey !== undefined) next.connKey = preState.connKey;
        }
        return next;
      },
      { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS },
    );
    let rb = runRollback();
    if (!rb.ok) rb = runRollback();
    return rb;
  };
  const rollbackWarning = (rb) => {
    if (rb.ok || !command.personal || preState.destination === "personal") return "";
    return preState.upload
      ? ` Warning: could not revert destination change (state lock busy); upload may still be on — run ${typed("off")} to stop recording.`
      : " Warning: could not revert destination change (state lock busy); upload remains off.";
  };
  let committedCount = 0;
  let remoteUncertain = false;
  try {
    if (command.personal) {
      const refused = await lockPersonal(client, hostSessionId, config, signal, entryPrivacyGen, null, null, { replayingHistory: true });
      if (refused) return refused;
      entryPrivacyGen += 1;
      syncGen = entryPrivacyGen;
    }
    let abortedBySwitch = false;
    const saved = mutateState(
      config.dataDir,
      hostSessionId,
      (cur) => {
        if ((cur.privacyGen ?? 0) !== entryPrivacyGen) {
          abortedBySwitch = true;
          return null;
        }
        const scoped = sessionBinding(cur, connKey) === "rotate"
          ? { ...cur, targetPaused: undefined, connKey }
          : applyConnectionScope(cur, connKey).state;
        // Keep `upload: false` on disk during sync preparation so even a
        // persistent state-lock timeout before commit cannot leave automatic
        // upload stuck enabled. `syncHistory` flips `upload: true` atomically
        // once messages commit (or empty history finishes).
        return {
          ...scoped,
          ...(sessionEvent(input).transcript ? { transcriptPath: sessionEvent(input).transcript } : {}),
          upload: preState.upload,
          privacyGen: entryPrivacyGen + 1,
        };
      },
      { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS },
    );
    if (abortedBySwitch) {
      return "EverOS: sync cancelled because upload state changed while starting.";
    }
    if (!saved.ok) {
      const rb = rollbackSync(syncGen);
      return `EverOS: could not save session state during sync (state is busy or unwritable). Please retry.${rollbackWarning(rb)}`;
    }
    syncGen = saved.state.privacyGen ?? 0;
    let syncedOk = false;
    const result = await syncHistory(
      client,
      hostSessionId,
      input,
      {
        config,
        debug,
        allowDeferredUpload,
        onRemoteCommit: (n) => { committedCount += n; },
        onRemoteUncertain: () => { remoteUncertain = true; },
        onSynced: () => { syncedOk = true; },
      },
      signal,
      syncGen,
      null,
    );
    let rbWarn = "";
    // Only roll back when ZERO messages committed remotely AND no in-flight
    // batch failed with an uncertain transport/timeout outcome: if batch 1
    // already landed on the engine (confirmed or response-lost), we MUST keep
    // `syncIntent` intact so retrying /sync recovers batch-2 compactions.
    if (!syncedOk && committedCount === 0 && !remoteUncertain) {
      const rb = rollbackSync(syncGen);
      rbWarn = rollbackWarning(rb);
    }
    const personalApplied = command.personal && (syncedOk || committedCount > 0);
    return (personalApplied ? result + " " + PERSONAL_GUIDANCE : result) + rbWarn;
  } catch (error) {
    const rb = committedCount === 0 && !remoteUncertain ? rollbackSync(syncGen) : { ok: true, written: false };
    const rbWarn = rollbackWarning(rb);
    if (serviceFailure(error) === "gone" || serviceFailure(error) === "replaced") return deleted + rbWarn;
    debug(`sync failed: ${error.message}`);
    return `EverOS: sync failed: ${describeError(error)}.${rbWarn}`;
  }
}

export async function runCommand(command, input, ctx) {
  const event = sessionEvent(input);
  const rawId = typeof event.id === "string" ? event.id.trim() : "";
  const hasRealSessionId = Boolean(rawId && rawId !== "unknown" && rawId !== "default" && event.id.length <= 512);
  const hostSessionId = hasRealSessionId ? event.id : "unknown";
  const primary = ctx.primary !== false && event.primary !== false;
  const parentSession = ctx.parentSession ?? event.parentSessionId ?? null;
  if (!primary && !["off", "status"].includes(command.name)) {
    return { stop: "EverOS: only primary user sessions can change connection, destination, or sync settings." };
  }
  if (["off", "on", "pause", "resume", "status", "personal", "sync"].includes(command.name) && !hasRealSessionId) {
    return { stop: "EverOS: could not identify this conversation. No setting was changed." };
  }
  if (["sync", "on", "resume", "personal"].includes(command.name) &&
      sessionBinding(readState(ctx.config.dataDir, hostSessionId), connectionKey(ctx.config)) === "pause") {
    return { stop: switchHint };
  }
  const said = {
    profile: async () => {
      const { manageProfiles } = await import("../connection/profiles.js");
      return manageProfiles(command.input, ctx.config, ctx.env);
    },
    confirm: async () => {
      const { config } = ctx;
      if (hasRealSessionId && config.needsApproval && command.code === config.needsApproval.slice(0, 8)) {
        // A delayed Stop must never auto-save an earlier unconfirmed message.
        // Preserve /off. Only new turns (or explicit sync) cross this boundary.
        const pre = readStateDetail(config.dataDir, hostSessionId);
        const transcriptPath = sessionEvent(input).transcript ?? (pre.ok ? pre.state.transcriptPath : null);
        const floor = await transcriptFloor(transcriptPath);
        const result = mutateState(config.dataDir, hostSessionId, cur => {
          const nextGen = (cur.privacyGen ?? 0) + 1;
          const next = { ...cur, hadOffGap: true, privacyGen: nextGen };
          if (floor) next.privacyFloor = { ...floor, privacyGen: nextGen };
          else delete next.privacyFloor;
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
    pause: () => off(hostSessionId, ctx, true),
    resume: () => on(hostSessionId, input, ctx, true),
    status: () => status(hostSessionId, { ...ctx, primary, parentSession }, event.cwd),
    personal: () => personal(hostSessionId, input, ctx),
    sync: () => sync(hostSessionId, command, input, ctx),
  };
  return { stop: await said[command.name]() };
}
