import { sessionEvent } from "#everos/host-input";
import { serviceFailure } from "#everos/errors";
import { localStatusReason, sessionBinding, switchHint } from "../memory/session-policy.js";
import { webLogin } from "../onboarding/browser-login.js";
import { isConnected, loadConfig } from "#everos/configuration";
import { confirmShared, onboarding } from "../connection/connect.js";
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
    ? "EverOS \u5df2\u6682\u505c\u672c\u6b21\u5bf9\u8bdd\u7684\u81ea\u52a8\u8bb0\u5f55\u548c\u53ec\u56de\u3002\u4f60\u4ecd\u53ef\u4e3b\u52a8\u67e5\u8be2\u6709\u6743\u9650\u7684\u5185\u5bb9\u3002\u8bf4\u300c\u6062\u590d\u8bb0\u5f55\u300d\u5373\u53ef\u4ece\u4e0b\u4e00\u6761\u6d88\u606f\u7ee7\u7eed\uff0c\u6682\u505c\u671f\u95f4\u7684\u5185\u5bb9\u4e0d\u4f1a\u8865\u4f20\u3002"
    : "EverOS: automatic recording and recall are paused for this conversation. You can still ask to read authorized content. Say \u201cresume recording\u201d to continue from the next message. Paused messages stay private.";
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
      if (pauseOnly && (!meta.loadedOk || (alreadyOff && !cur.paused))) return null;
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
    ? "EverOS \u5df2\u89e3\u9664\u672c\u6b21\u5bf9\u8bdd\u7684\u6682\u505c\u3002\u4ece\u4e0b\u4e00\u6761\u6d88\u606f\u8d77\uff0c\u9a8c\u8bc1\u6743\u9650\u540e\u624d\u4f1a\u7ee7\u7eed\u8bb0\u5f55\u3002\u6682\u505c\u671f\u95f4\u7684\u5185\u5bb9\u4e0d\u4f1a\u8865\u4f20\u3002"
    : "EverOS: this conversation resumes from your next message, subject to permission checks. No paused messages will be sent.";
  return "EverOS: upload is on again for this session, from your next message, in the same session. What was said while it was off is not sent.";
}

async function status(hostSessionId, { config, debug, env }, cwd) {
  const detail = readStateDetail(config.dataDir, hostSessionId);
  if (!detail.ok) {
    return `EverOS: session state is unreadable; uploading and memory tools are paused for safety. Run ${typed("off")} or ${typed("on")} to reset this session's state.`;
  }
  const reason = localStatusReason(detail, connectionKey(config));
  if (reason === "target_paused") return switchHint;
  if (reason) return statusLine(applyConnectionScope(detail.state, connectionKey(config)).state, config);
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
  // The local switch alone cannot tell whether this session is eligible.
  const mode = updated.destination === "auto" ? "" : zh ? "本次对话的记录位置由你指定。" : "You chose this conversation’s destination.";
  const local = zh ? `本机会话的上传开关已开启，可用 ${typed("off")} 暂停。`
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
  let entryPrivacyGen = preDetail.state.privacyGen ?? 0;
  const connKey = connectionKey(config);
  const client = createClient(config);
  const signal = deadline(SYNC_DEADLINE_MS);
  try {
    if (command.personal) {
      const refused = await lockPersonal(client, hostSessionId, config, signal, entryPrivacyGen, null, null, { replayingHistory: true });
      if (refused) return refused;
      entryPrivacyGen += 1;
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
        const scoped = applyConnectionScope(cur, connKey).state;
        return { ...scoped, ...(sessionEvent(input).transcript ? { transcriptPath: sessionEvent(input).transcript } : {}), upload: true, privacyGen: entryPrivacyGen + 1 };
      },
      { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS },
    );
    if (abortedBySwitch) {
      return "EverOS: sync cancelled because upload state changed while starting.";
    }
    if (!saved.ok) {
      return "EverOS: could not save session state during sync (state is busy or unwritable). Please retry.";
    }
    const syncGen = saved.state.privacyGen ?? 0;
    const result = await syncHistory(client, hostSessionId, input, { config, debug }, signal, syncGen, null);
    return command.personal ? result + " " + PERSONAL_GUIDANCE : result;
  } catch (error) {
    if (serviceFailure(error) === "gone" || serviceFailure(error) === "replaced") return deleted;
    debug(`sync failed: ${error.message}`);
    return `EverOS: sync failed: ${describeError(error)}.`;
  }
}

export async function runCommand(command, input, ctx) {
  const event = sessionEvent(input);
  const hostSessionId = event.id ?? "unknown";
  if (["pause", "resume"].includes(command.name) &&
      (typeof event.id !== "string" || !event.id.trim() || event.id.length > 512)) {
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
      if (config.needsApproval && command.code === config.needsApproval.slice(0, 8)) {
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
    status: () => status(hostSessionId, ctx, event.cwd),
    personal: () => personal(hostSessionId, input, ctx),
    sync: () => sync(hostSessionId, command, input, ctx),
  };
  return { stop: await said[command.name]() };
}
