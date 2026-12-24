import { invokeTool, isMissingCallingSession } from "#everos/transport";
import { connectionKey, ensureConnectionScope, readStateDetail, sessionIdFor } from "#everos/session-store";
import { isConnected, loadConfig } from "#everos/configuration";
import { includesCredential } from "#everos/credentials";
import { createClient } from "#everos/memory-client";
import { resumeApplications } from "../onboarding/claim-credential.js";
import { afterProjectRead } from "../onboarding/onboarding-outcome.js";
import { resolveAnchors } from "../project/anchors.js";
import { onboarding } from "../connection/connect.js";
import { automaticDecision, ensureSessionDetail } from "../memory/session.js";
import { projectToolInput } from "../project/project-tools.js";
import { authorizeTool, effectiveToolState, isSubagentAllowedTool, projectScopeFor, toolPrivacyChanged, toolPrivacySnapshot } from "./tool-access.js";
import { searchInput } from "./search.js";

const MCP_CALL_TIMEOUT_MS = 30_000;

// Recheck against the current connection even if no credential was issued.
// An explicit project request can resume only that project's application.
export async function prepareProjectUse({ config, tool, args, session, turn, signal, env = process.env, primary = true, parentSession = null }) {
  const current = () => authorizeTool(tool, args, session, config, turn, { primary, parentSession });
  const access = current();
  const id = args?.project_id;
  if (!primary || tool === "everos_status" || access.deny || access.local || typeof id !== "string" || !id.trim() || id === "current" || id === "*") {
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
  return Boolean(state?.wrote || state?.hasEngineTurns || state?.personalConfirmed || state?.opened);
}

/**
 * Shared 404 calling-session repair helper used by both native `invokeSessionTool`
 * and stdio `repairMissingBridgeSession`. Never opens a recording session when
 * recording is off (`uploadOff`) or project automatic recording is `read_only` /
 * `project_off`; instead falls back once to a pinned `project_id` call without
 * the nonexistent session field.
 */
async function attemptMissingSessionRepair({
  config,
  tool,
  input,
  hostSessionId,
  cwd,
  signal,
  entryGen,
  ownSession,
  primary,
  parentSession = null,
  uploadOff = false,
}) {
  const sessionField = tool === "memory_search" ? "caller_session_id" : "session";
  let stripMissingSession = uploadOff;
  if (!uploadOff) {
    const connScoped = ensureConnectionScope(config.dataDir, hostSessionId, config);
    if (!connScoped.ok) return { repaired: false };
    const repairClient = createClient(config);
    const repairSignal = signal ?? AbortSignal.timeout(MCP_CALL_TIMEOUT_MS);
    try {
      const decision = await automaticDecision(repairClient, {
        hostSessionId,
        dataDir: config.dataDir,
        cwd: cwd ?? null,
        signal: repairSignal,
        expectedPrivacyGen: entryGen,
      });
      if (decision.destination) {
        await ensureSessionDetail(repairClient, {
          hostSessionId,
          dataDir: config.dataDir,
          cwd: cwd ?? null,
          memory: config.memory,
          signal: repairSignal,
          debug: () => {},
          permission: decision.destination,
          expectedPrivacyGen: entryGen,
          forceOpen: true,
        });
      } else if (decision.reason === "read_only" || decision.reason === "project_off") {
        stripMissingSession = true;
      } else {
        const afterDecision = readStateDetail(config.dataDir, hostSessionId);
        if (!afterDecision.ok || !afterDecision.state.upload || (afterDecision.state.privacyGen ?? 0) !== entryGen) {
          return { repaired: false, privacyChanged: true };
        }
        return { repaired: false };
      }
    } catch {
      return { repaired: false };
    }
  }
  if (config.isCurrent && !config.isCurrent()) return { repaired: false, connectionChanged: true };
  const afterDetail = readStateDetail(config.dataDir, hostSessionId);
  if (
    !afterDetail.ok
    || afterDetail.state.targetPaused
    || (afterDetail.state.privacyGen ?? 0) !== entryGen
    || (uploadOff ? afterDetail.state.upload !== false : !afterDetail.state.upload)
  ) {
    return { repaired: false, privacyChanged: true };
  }

  // Drop a pre-rotation or purged own session ID from `input` only when it
  // matched `ownSession`; foreign IDs never reach this line.
  const retryInput = input?.[sessionField] === ownSession
    ? Object.fromEntries(Object.entries(input).filter(([k]) => k !== sessionField))
    : input;
  const check = authorizeTool(tool, retryInput, hostSessionId, config, undefined, { primary, parentSession });
  if (check.deny) return { repaired: false, deny: check.deny };
  const retryScope = projectToolInput(tool, retryInput, hostSessionId, config, { primary, parentSession });
  if (retryScope.deny) return { repaired: false, deny: retryScope.deny };
  let retrySent = retryScope.updatedInput ?? retryInput;
  if (stripMissingSession) {
    if (!retrySent?.project_id) return { repaired: false };
    const { [sessionField]: _omit, ...withoutSession } = retrySent;
    retrySent = withoutSession;
  } else if (!retrySent?.[sessionField]) {
    return { repaired: false };
  }
  return { repaired: true, updatedInput: retrySent };
}

// Typed tool hosts have no raw protocol envelope. They pass validated inputs
// here for session attachment, a single guarded repair and optional introduction.
export async function invokeSessionTool(toolName, args, { config, cwd, hostSessionId, signal, primary = true, parentSession = null }) {
  const connKey = connectionKey(config);
  const detail = effectiveToolState(config.dataDir, hostSessionId || "unknown", { primary, parentSession, connection: connKey });
  if (!detail.ok) {
    return { ok: false, text: "EverOS: session state is unreadable; memory tools are paused." };
  }
  const scopedState = projectScopeFor(detail.state, connKey);
  const effectiveCwd = scopedState.destination === "personal" ? null : cwd;

  const initialSnap = toolPrivacySnapshot(config.dataDir, hostSessionId || "unknown", {
    primary, parentSession, connection: connKey,
  });

  function recheckBeforeOrAfter(name, sent, baselineSnap, afterSend = false) {
    const isWrite = !isSubagentAllowedTool(name);
    const verifyHint = afterSend && isWrite
      ? "EverOS: session privacy or connection changed while this write was in flight. Verify whether it took effect before retrying."
      : null;
    if (config.isCurrent && !config.isCurrent()) {
      return verifyHint ?? "Connection changed. Retry the request.";
    }
    const latest = authorizeTool(name, sent, hostSessionId, config, undefined, { primary, parentSession });
    if (latest.deny) return verifyHint ?? latest.deny;
    const currentSnap = toolPrivacySnapshot(config.dataDir, hostSessionId || "unknown", {
      primary, parentSession, connection: connKey,
    });
    if (toolPrivacyChanged(baselineSnap, currentSnap)) {
      return verifyHint ?? "EverOS: session privacy settings changed. Retry this request.";
    }
    return null;
  }

  async function callProjectTool(name, sent, baselineSnap = initialSnap) {
    const preDeny = recheckBeforeOrAfter(name, sent, baselineSnap, false);
    if (preDeny) return { ok: false, text: preDeny };
    const res = await callEngineMcp(config, effectiveCwd, name, sent, signal);
    const postDeny = recheckBeforeOrAfter(name, sent, baselineSnap, true);
    if (postDeny) return { ok: false, text: postDeny };
    if (!primary || !res.ok || !sent?.project_id) return res;
    const note = await afterProjectRead(config, sent.project_id, hostSessionId, name, res.text, sent).catch(() => null);
    if (!note?.introduction || includesCredential(note)) return res;
    return { ...res, text: res.text + "\n" + JSON.stringify(note) };
  }

  async function scoped(name, input) {
    const scope = projectToolInput(name, input, hostSessionId, config, { primary, parentSession });
    if (scope.deny) return { ok: false, text: scope.deny };
    const sent = scope.updatedInput ?? input;
    const res = await callProjectTool(name, sent);
    if (!primary || !isMissingCallingSession(res) || !hostSessionId) return res;

    // Self-heal once when a locally cached project binding references an engine
    // session that has not been opened yet (or was purged and needs rotation).
    const sessionField = name === "memory_search" ? "caller_session_id" : "session";
    const entryGen = initialSnap[0]?.privacyGen ?? 0;
    const latestDetail = readStateDetail(config.dataDir, hostSessionId);
    if (!latestDetail.ok || latestDetail.missing || latestDetail.state.targetPaused || (latestDetail.state.privacyGen ?? 0) !== entryGen) return res;
    const latest = projectScopeFor(latestDetail.state, connectionKey(config));
    if (!hasLocalProjectBinding(latest)) return res;
    const ownSession = latest.engineSessionId || sessionIdFor(hostSessionId);
    if (sent?.[sessionField] !== ownSession) return res;
    if (config.isCurrent && !config.isCurrent()) return { ok: false, text: "Connection changed. Retry the request." };

    const repair = await attemptMissingSessionRepair({
      config,
      tool: name,
      input,
      hostSessionId,
      cwd: effectiveCwd ?? null,
      signal,
      entryGen,
      ownSession,
      primary,
      parentSession,
      uploadOff: latestDetail.state.upload === false,
    });
    if (repair.connectionChanged) return { ok: false, text: "Connection changed. Retry the request." };
    if (repair.privacyChanged) return { ok: false, text: "EverOS: session privacy settings changed. Retry this request." };
    if (repair.deny) return { ok: false, text: repair.deny };
    if (!repair.repaired || !repair.updatedInput) return res;
    const retrySnap = toolPrivacySnapshot(config.dataDir, hostSessionId || "unknown", {
      primary, parentSession, connection: connKey,
    });
    if ((retrySnap[0]?.privacyGen ?? 0) !== entryGen) {
      return { ok: false, text: "EverOS: session privacy settings changed. Retry this request." };
    }
    return callProjectTool(name, repair.updatedInput, retrySnap);
  }

  if (toolName === "memory_search") {
    const { input: cleaned, error } = searchInput(args, config);
    if (error) return { ok: false, text: error };
    if (!cleaned.project_id) delete cleaned.project_id;
    const scopedProjectSearch = typeof cleaned.project_id === "string" && cleaned.project_id !== "*";
    const ownSession = hostSessionId ? (scopedState.engineSessionId || sessionIdFor(hostSessionId)) : null;
    const canSendPersonalSession = primary
      && !scopedProjectSearch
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

function hasLocalProjectBinding(state) {
  if (!state || state.destination === "personal") return false;
  return Boolean(
    state.destination === "project"
      ? state.boundProject?.id
      : (state.project === null ? false : (state.project?.id ?? state.initialProject)),
  );
}

/**
 * Single guarded repair for primary MCP bridge calls whose local project
 * binding references an engine session that has not been opened yet (e.g. a
 * fresh session whose first turn skipped recall before calling board/search).
 */
export async function repairMissingBridgeSession({ config, tool, args, hostSessionId, cwd, signal, expectedPrivacyGen = null }) {
  if (!hostSessionId || !config?.url || !config?.key) return { repaired: false };
  const sessionField = tool === "memory_search" ? "caller_session_id" : "session";
  const latestDetail = readStateDetail(config.dataDir, hostSessionId);
  if (!latestDetail.ok || latestDetail.missing || latestDetail.state.targetPaused) return { repaired: false };
  const entryGen = expectedPrivacyGen ?? (latestDetail.state.privacyGen ?? 0);
  if ((latestDetail.state.privacyGen ?? 0) !== entryGen) return { repaired: false, privacyChanged: true };
  const connKey = connectionKey(config);
  const latest = projectScopeFor(latestDetail.state, connKey);
  // Repair only when a concrete local project binding already exists so a cold
  // 404 never resolves workspace/plugin anchors or pins an unresolved auto session.
  if (!hasLocalProjectBinding(latest)) return { repaired: false };
  const ownSession = latest.engineSessionId || sessionIdFor(hostSessionId);
  if (args?.[sessionField] !== ownSession) return { repaired: false };
  if (config.isCurrent && !config.isCurrent()) return { repaired: false, privacyChanged: true };

  const repair = await attemptMissingSessionRepair({
    config,
    tool,
    input: args,
    hostSessionId,
    cwd: cwd ?? null,
    signal,
    entryGen,
    ownSession,
    primary: true,
    uploadOff: latestDetail.state.upload === false,
  });
  if (repair.connectionChanged) return { repaired: false, privacyChanged: true };
  return repair;
}
