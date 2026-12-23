import { invokeTool, isMissingCallingSession } from "#everos/transport";
import { applyConnectionScope, connectionKey, ensureConnectionScope, readStateDetail, sessionIdFor } from "#everos/session-store";
import { isConnected, loadConfig } from "#everos/configuration";
import { includesCredential } from "#everos/credentials";
import { createClient } from "#everos/memory-client";
import { resumeApplications } from "../onboarding/claim-credential.js";
import { afterProjectRead } from "../onboarding/onboarding-outcome.js";
import { resolveAnchors } from "../project/anchors.js";
import { onboarding } from "../connection/connect.js";
import { ensureSessionDetail } from "../memory/session.js";
import { projectToolInput } from "../project/project-tools.js";
import { authorizeTool } from "./tool-access.js";
import { searchInput } from "./search.js";

const MCP_CALL_TIMEOUT_MS = 30_000;

// Recheck against the current connection even if no credential was issued.
// An explicit project request can resume only that project's application.
export async function prepareProjectUse({ config, tool, args, session, turn, signal, env = process.env }) {
  const current = () => authorizeTool(tool, args, session, config, turn);
  const access = current();
  const id = args?.project_id;
  if (access.deny || access.local || typeof id !== "string" || !id.trim() || id === "current" || id === "*") {
    return { config, access };
  }
  const pending = "Access has not been verified. Check everos_status. Do not reapply.";
  try {
    const rows = await resumeApplications({ config, env, trigger: "project_use", projectId: id, signal });
    if (rows.some(row => row.changed)) config = loadConfig(env);
    return { config, access: current(), pending: rows.some(row => row.status !== "joined") ? pending : null };
  } catch {
    return { config, access: current(), pending };
  }
}

export function useAnchors(target, personal) {
  return !personal && (!target || target === "current");
}

export async function callEngineMcp(config, cwd, toolName, args, signal) {
  if (includesCredential(args)) return { ok: false, text: "EverOS: remove credentials from the tool input." };
  if (!isConnected(config)) {
    return { ok: false, text: onboarding(config) };
  }
  const anchors = cwd && useAnchors(args?.project_id, false)
    ? resolveAnchors(cwd).map(encodeURIComponent).join(",") : null;
  return invokeTool(config, toolName, args, signal ?? AbortSignal.timeout(MCP_CALL_TIMEOUT_MS), anchors);
}

function hasEngineSession(state) {
  return Boolean(state?.wrote || state?.hasEngineTurns || state?.personalConfirmed);
}

// Typed tool hosts have no raw protocol envelope. They pass validated inputs
// here for session attachment, a single guarded repair and optional introduction.
export async function invokeSessionTool(toolName, args, { config, cwd, hostSessionId, signal }) {
  const detail = readStateDetail(config.dataDir, hostSessionId || "unknown");
  const scopedState = detail.ok ? applyConnectionScope(detail.state, connectionKey(config)).state : detail.state;
  const effectiveCwd = detail.ok && scopedState.destination === "personal" ? null : cwd;

  async function callProjectTool(name, sent) {
    const res = await callEngineMcp(config, effectiveCwd, name, sent, signal);
    if (!res.ok || !sent?.project_id) return res;
    const note = await afterProjectRead(config, sent.project_id, hostSessionId, name, res.text, sent).catch(() => null);
    if (!note?.introduction || includesCredential(note)) return res;
    return { ...res, text: res.text + "\n" + JSON.stringify(note) };
  }

  async function scoped(name, input) {
    const scope = projectToolInput(name, input, hostSessionId, config);
    if (scope.deny) return { ok: false, text: scope.deny };
    const sent = scope.updatedInput ?? input;
    const res = await callProjectTool(name, sent);
    if (!isMissingCallingSession(res) || !hostSessionId) return res;

    // Self-heal once when a locally cached project binding references an engine
    // session that has not been opened yet (or was purged and needs rotation).
    const sessionField = name === "memory_search" ? "caller_session_id" : "session";
    const latestDetail = readStateDetail(config.dataDir, hostSessionId);
    if (!latestDetail.ok || !latestDetail.state.upload) return res;
    const { state: latest } = applyConnectionScope(latestDetail.state, connectionKey(config));
    if (latest.destination === "personal") return res;
    const ownSession = latest.engineSessionId || sessionIdFor(hostSessionId);
    if (sent?.[sessionField] !== ownSession) return res;
    if (config.isCurrent && !config.isCurrent()) return { ok: false, text: "Connection changed. Retry the request." };

    const connScoped = ensureConnectionScope(config.dataDir, hostSessionId, config);
    if (!connScoped.ok) return res;
    try {
      await ensureSessionDetail(createClient(config), {
        hostSessionId,
        dataDir: config.dataDir,
        cwd: effectiveCwd ?? process.cwd(),
        memory: config.memory,
        signal: signal ?? AbortSignal.timeout(MCP_CALL_TIMEOUT_MS),
        debug: () => {},
      });
    } catch {
      return res;
    }
    if (config.isCurrent && !config.isCurrent()) return { ok: false, text: "Connection changed. Retry the request." };

    // Drop a pre-rotation own session ID from `input` only when it matched
    // `ownSession`; foreign IDs never reach this line.
    const retryInput = input?.[sessionField] === ownSession
      ? Object.fromEntries(Object.entries(input).filter(([k]) => k !== sessionField))
      : input;
    const check = authorizeTool(name, retryInput, hostSessionId, config);
    if (check.deny) return { ok: false, text: check.deny };
    const retryScope = projectToolInput(name, retryInput, hostSessionId, config);
    if (retryScope.deny) return { ok: false, text: retryScope.deny };
    const retrySent = retryScope.updatedInput ?? retryInput;
    if (!retrySent?.[sessionField]) return res;
    return callProjectTool(name, retrySent);
  }

  if (toolName === "memory_search") {
    if (!detail.ok || !detail.state.upload) {
      return { ok: false, text: "EverOS: memory search is paused for this session." };
    }
    const { input: cleaned, error } = searchInput(args, config);
    if (error) return { ok: false, text: error };
    if (!cleaned.project_id) delete cleaned.project_id;
    const scopedProjectSearch = typeof cleaned.project_id === "string" && cleaned.project_id !== "*";
    const ownSession = hostSessionId ? (scopedState.engineSessionId || sessionIdFor(hostSessionId)) : null;
    const canSendPersonalSession = !scopedProjectSearch
      && Boolean(ownSession)
      && hasEngineSession(scopedState)
      && (scopedState.destination !== "personal" || scopedState.personalConfirmed === true);
    const mcpArgs = {
      ...cleaned,
      query: String(args?.query ?? ""),
      ...(canSendPersonalSession && !cleaned.caller_session_id
        ? { caller_session_id: ownSession }
        : {}),
    };
    return scoped("memory_search", mcpArgs);
  }
  return scoped(toolName, args);
}
