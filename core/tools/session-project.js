import { serviceFailure } from "#everos/errors";
import { isAbsolute } from "node:path";
import { assistantScope, createClient, deadline } from "#everos/memory-client";
import { isConnected } from "#everos/configuration";
import { connectionKey, mutateState, readStateDetail, requestToolRefresh } from "#everos/session-store";
import { COMMAND_DEADLINE_MS, STATE_COMMAND_LOCK_TIMEOUT_MS } from "../../ports/constants.js";
import { transcriptFloor } from "../../ports/transcript.js";
import { recordingBlock, sameIdentity, writable, verifiedProjects } from "../connection/connection-policy.js";
import { displayName, useChinese } from "../connection/connection-summary.js";
import { sessionLocation } from "../memory/session.js";
import { sessionBinding } from "../memory/session-policy.js";

const failures = {
  start_new_session: "Keep the current destination. Start a new conversation in the requested project without copying this conversation.",
  not_writable: "Write access or automatic memory permission for this project is unavailable. No settings changed.",
  unverified: "The conversation or destination could not be verified. Nothing changed.",
  changed: "The conversation or identity changed during verification. Check it again.",
};
const refuse = status => ({ ok: false, status, message: failures[status] });

// A legacy command names a project, but leaves the intended operation ambiguous.
// This menu must work even with recording off. Do not fetch a project, touch the
// transcript, issue a grant or write any session state just to present choices.
export function projectSyncChoices(project, config) {
  const zh = useChinese(config);
  const target = displayName({ name: project }, config.key) || (zh ? "指定的项目" : "the requested project");
  return zh
    ? `请选择一项。当前设置不变，尚未上传历史。\n1. 从现在开始记录到${target}（沿用当前记录设置，不补传）\n2. 导入历史对话到${target}（先确认范围，不改变当前对话）\n3. 取消`
    : `Choose one action. Settings are unchanged and no history was sent.\n1. Assign this conversation to ${target} from now on. Keep recording settings.\n2. Import history into ${target} after reviewing the selection. Keep this conversation unchanged.\n3. Cancel`;
}

// The host supplies the current conversation, checkout and transcript. Only
// projectId may come from tool arguments. Never open a session or append here.
export async function assignSessionProject({
  hostSessionId, projectId, config, cwd, transcriptPath, signal = deadline(COMMAND_DEADLINE_MS),
}) {
  if (typeof hostSessionId !== "string" || !hostSessionId.trim() || hostSessionId === "unknown" ||
      hostSessionId.length > 512 || typeof projectId !== "string" || !projectId.trim() ||
      !config?.dataDir || !isConnected(config) || config.needsApproval || config.profileError) return refuse("unverified");
  const { dataDir } = config;
  const before = readStateDetail(dataDir, hostSessionId);
  if (!before.ok) return refuse("unverified");
  const state = before.state;
  const connKey = connectionKey(config);
  if (sessionBinding(state, connKey) === "pause" || state.targetPaused ||
      state.destination === "personal") return refuse("start_new_session");
  if (state.autoPaused || state.awaitingProject || state.personalCheck === "blocked" ||
      state.syncIntent || (state.connKey !== connKey && state.savedConnections?.[connKey])) return refuse("unverified");
  const existing = state.boundProject?.id ?? state.project?.id ?? state.initialProject;
  if (existing && existing !== projectId) return refuse("start_new_session");
  if (!existing && (state.wrote || state.hasEngineTurns || state.autoConfirmed ||
      state.engineSessionId || state.personalConfirmed)) return refuse("start_new_session");
  if (!existing && (typeof cwd !== "string" || !isAbsolute(cwd))) return refuse("unverified");
  try {
    const client = createClient(config);
    const me = await client.identity(signal);
    if (!sameIdentity(config, me) || !verifiedProjects(me)) return refuse("unverified");
    const target = me.projects.find(p => p.id === projectId);
    if (!writable(target)) return refuse("not_writable");
    const scope = await assistantScope(client, signal);
    if (!scope) return refuse("unverified");
    if (recordingBlock(scope, me, projectId)) return refuse("not_writable");
    const result = {
      ok: true, recording: "unchanged", project_id: projectId,
      project_name: displayName(target, config.key) || undefined,
    };
    const where = await sessionLocation(client, { hostSessionId, dataDir, cwd, me, signal });
    if (where.project === undefined) return refuse("unverified");
    if (where.project !== null || where.hasEngineTurns !== undefined) {
      if (where.project?.id !== projectId) return refuse("start_new_session");
      if (existing || where.hasEngineTurns !== undefined) {
        return { ...result, status: "already_assigned", message: "This conversation already belongs to that project." };
      }
    } else {
      // An unmatched checkout can still belong to a project the user lost.
      // Reuse the original anchor digests and fail closed on older services.
      const anchors = where.personalCheck ?? state.recordingAnchors;
      if (!anchors?.length || existing) return refuse("unverified");
      const check = await client.recordingCheck(anchors, signal);
      if (check?.pause !== false || check.pending_approval) return refuse("unverified");
    }
    const path = transcriptPath ?? state.transcriptPath;
    const floor = path ? await transcriptFloor(path) : null;
    const project = { id: projectId, name: result.project_name ?? projectId };
    const saved = mutateState(dataDir, hostSessionId, cur => {
      if (signal.aborted || (config.isCurrent && !config.isCurrent()) || connectionKey(config) !== connKey ||
          JSON.stringify(cur) !== JSON.stringify(state)) return null;
      // Invalidate delayed Stop events and all historical turns. With no
      // transcript, only a fresh host authorization can admit the next turn.
      const privacyGen = (cur.privacyGen ?? 0) + 1;
      return {
        ...cur, connKey, destination: "project", boundProject: project, project,
        privacyGen, protectHistory: true, hadOffGap: true, prompts: {}, turnAuth: {},
        transcriptPath: path, privacyFloor: floor ? { ...floor, privacyGen } : undefined,
        allowedTurns: undefined, allowedTurnsPath: undefined, requestedRead: undefined,
      };
    }, { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS });
    if (!saved.ok) return refuse("unverified");
    if (!saved.written) return refuse("changed");
    requestToolRefresh(dataDir);
    return { ...result, status: "assigned", message: "Assigned from the next message. Recording settings are unchanged. No history was sent." };
  } catch (error) {
    return refuse(serviceFailure(error) === "changed" ? "changed" : "unverified");
  }
}
