/**
 * INVARIANT: Recording switches (`/off`, pause, `outside_projects`, `project_ids`)
 * govern automatic hook recall/capture ONLY — never block MCP tools here based on
 * `state.upload` or `state.paused`. MCP tools are restricted solely by scope isolation
 * (bound project / `/personal`) and real-time server ACL.
 */
import { sessionBinding, switchHint } from "../memory/session-policy.js";
import { applyConnectionScope, engineSessionIdFor, readStateDetail, connectionKey } from "#everos/session-store";
import { COMMAND_PREFIX } from "../../ports/constants.js";

const PERSONAL_TOOLS = new Set(["memory_search", "read", "raw_read", "memory_rule", "memory_rule_set"]);
const concrete = (value) => value !== undefined && value !== null && value !== "";

function foreignSessionFilter(filters, ownSession) {
  if (!filters || typeof filters !== "object") return false;
  if (Array.isArray(filters)) return filters.some((filter) => foreignSessionFilter(filter, ownSession));
  return Object.entries(filters).some(([key, value]) => {
    if (key !== "session_id") return foreignSessionFilter(value, ownSession);
    if (ownSession && value === ownSession) return false;
    return !(ownSession && value && typeof value === "object" && Object.keys(value).length === 1 && value.eq === ownSession);
  });
}

function isOwnSessionRef(ref, confirmedOwn) {
  if (!confirmedOwn || typeof ref !== "string") return false;
  const trimmed = ref.trim();
  const colon = trimmed.indexOf(":");
  if (colon === -1) return false;
  const prefix = trimmed.slice(0, colon).trim().toLowerCase();
  const target = trimmed.slice(colon + 1).trim();
  return prefix === "session" && target === confirmedOwn;
}

// Do not turn the presence of a project or a named tool into read access.
// Only a server-confirmed personal session may name its own session ID.
export function personalToolDenied(tool, rawInput, confirmedOwn) {
  if (tool === "everos_join") {
    return "EverOS: this session is in personal mode; everos_join is disabled. Start a normal session to join a project.";
  }
  const args = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
  const projectScope = concrete(args.project_id) || args.scope_kind === "project" || args.scope === "project" || args.scope?.kind === "project";
  const unsafeSearch = tool === "memory_search" && (
    (concrete(args.caller_session_id) && (!confirmedOwn || args.caller_session_id !== confirmedOwn))
    || foreignSessionFilter(args.filters, confirmedOwn)
  );
  const unsafeRead = tool === "read" && (
    !isOwnSessionRef(args.ref, confirmedOwn)
    || (Array.isArray(args.refs) ? args.refs.length > 0 : Boolean(args.refs))
    || (concrete(args.session) && args.session !== confirmedOwn)
  );
  const unsafeRawRead = tool === "raw_read" && (!confirmedOwn || args.session_id !== confirmedOwn);
  const unsafeRule = tool === "memory_rule" && (
    args.action !== "set"
    || concrete(args.rule_id)
    || concrete(args.id)
    || (concrete(args.scope_kind) && args.scope_kind !== "subject")
    || concrete(args.scope_id)
  );
  const unsafeRuleSet = tool === "memory_rule_set" && (
    concrete(args.rule_id)
    || (concrete(args.scope_kind) && args.scope_kind !== "subject")
    || concrete(args.scope_id)
  );
  if (PERSONAL_TOOLS.has(tool) && !projectScope && !unsafeSearch && !unsafeRead && !unsafeRawRead && !unsafeRule && !unsafeRuleSet) return null;
  return "EverOS: this session is in personal mode. Project/team board and Collab tools, project overrides, rule listings, and arbitrary-id memory or session access are not allowed. Start a new session to work in a project.";
}

export const SUBAGENT_ALLOWED_TOOLS = new Set([
  "memory_search",
  "read",
  "board",
  "current",
]);

export const PRIMARY_REQUIRED = {
  everos_join: "EverOS: everos_join is only allowed in primary user sessions, not subagent or background contexts.",
  everos_status: "Use a primary user session to check connection status.",
  everos_recording_settings: "Use a primary project conversation.",
  everos_session_project: "Use a primary conversation.",
  everos_connector: "Connect in a primary user session first.",
  everos_project_init: "Connect in a primary user session first.",
  everos_project_history: "Use a primary user session to preview or import history.",
};

const SUBAGENT_WRITE_DENY =
  "EverOS: only read-only memory tools (memory_search, read, board, current) are allowed in subagent sessions. Use a primary user session for write or setup operations.";

export function isSubagentAllowedTool(tool) {
  return typeof tool === "string" && SUBAGENT_ALLOWED_TOOLS.has(tool);
}

export function isPrimaryRequiredTool(tool) {
  return typeof tool === "string" && tool.length > 0 && !SUBAGENT_ALLOWED_TOOLS.has(tool);
}

export function projectScopeFor(state, connection) {
  if (!connection) return state;
  // Same-subject API key rotation preserves the conversation's project binding
  // and cache in ensureConnectionScope; preserve it here as well instead of wiping.
  if (sessionBinding(state, connection) === "rotate") return state;
  return applyConnectionScope(state, connection).state;
}

function mergePrivacyStates(ownState, parentState, connection) {
  const scopedOwn = projectScopeFor(ownState, connection);
  const scopedParent = projectScopeFor(parentState, connection);
  const upload = Boolean(ownState.upload && parentState.upload);
  const targetPaused = Boolean(
    ownState.targetPaused
    || parentState.targetPaused
    || sessionBinding(ownState, connection) === "pause"
    || sessionBinding(parentState, connection) === "pause"
  );
  // Apply parent's project routing state atomically as a unit so a stale child
  // cache or manual binding can never reopen a non-project or differently scoped parent.
  const parentPersonal = parentState.destination === "personal" || ownState.destination === "personal";
  const parentManualProject = !parentPersonal && scopedParent.destination === "project";
  const parentNoProject = !parentPersonal && !parentManualProject && (
    scopedParent.project === null
    || (scopedParent.project === undefined && scopedParent.initialProject === null)
  );
  const parentAutoProject = !parentPersonal && !parentManualProject && !parentNoProject && Boolean(
    scopedParent.project?.id || scopedParent.initialProject
  );
  let destination;
  let boundProject;
  let project;
  let initialProject;
  if (parentPersonal) {
    destination = "personal";
    boundProject = undefined;
    project = null;
    initialProject = null;
  } else if (parentManualProject) {
    destination = "project";
    boundProject = scopedParent.boundProject;
    project = scopedParent.project !== undefined ? scopedParent.project : scopedParent.boundProject;
    initialProject = scopedParent.initialProject !== undefined
      ? scopedParent.initialProject
      : scopedParent.boundProject?.id;
  } else if (parentNoProject) {
    destination = "auto";
    boundProject = undefined;
    project = null;
    initialProject = null;
  } else if (parentAutoProject) {
    destination = "auto";
    boundProject = undefined;
    project = scopedParent.project !== undefined
      ? scopedParent.project
      : (scopedParent.initialProject ? { id: scopedParent.initialProject } : null);
    initialProject = scopedParent.initialProject !== undefined
      ? scopedParent.initialProject
      : scopedParent.project?.id;
  } else {
    destination = scopedOwn.destination;
    boundProject = scopedOwn.boundProject;
    project = scopedOwn.project;
    initialProject = scopedOwn.initialProject;
  }
  return {
    ...ownState,
    connKey: connection ?? ownState.connKey ?? parentState.connKey,
    upload,
    destination,
    targetPaused,
    boundProject,
    project,
    initialProject,
  };
}

function privacyEntryFingerprint(dataDir, sessionId, connection) {
  const detail = readStateDetail(dataDir, sessionId);
  if (!detail.ok) return { id: sessionId, ok: false };
  const scoped = projectScopeFor(detail.state, connection);
  const destination = scoped.destination ?? "auto";
  // Fingerprint the effective project route rather than raw cache fields so
  // populating `project` cache for an already bound manual project never
  // triggers a false post-write privacy mismatch.
  let effectiveProject;
  if (destination === "personal") {
    effectiveProject = null;
  } else if (destination === "project") {
    effectiveProject = scoped.boundProject?.id ?? null;
  } else if (scoped.project === null || (scoped.project === undefined && scoped.initialProject === null)) {
    effectiveProject = null;
  } else {
    effectiveProject = scoped.project?.id ?? scoped.initialProject ?? undefined;
  }
  return {
    id: sessionId,
    ok: true,
    privacyGen: detail.state.privacyGen ?? 0,
    destination,
    personalConfirmed: Boolean(scoped.personalConfirmed),
    targetPaused: Boolean(detail.state.targetPaused || sessionBinding(detail.state, connection) === "pause"),
    effectiveProject,
  };
}

// Covers own session + 1 distinct directParent + 8 ancestor levels x 2 aliases (e.g. QwenWork).
const MAX_PRIVACY_SESSION_IDS = 18;

function collectPrivacySessionIds(session, { primary = true, parentSession = null } = {}) {
  const ids = [];
  const seen = new Set();
  if (typeof session === "string" && session.trim()) {
    const ownId = session.trim();
    seen.add(ownId);
    ids.push(ownId);
  }
  if (primary === false) {
    const rawAncestors = Array.isArray(parentSession) ? parentSession : (parentSession ? [parentSession] : []);
    for (const candidate of rawAncestors) {
      if (seen.size >= MAX_PRIVACY_SESSION_IDS) break;
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      const ancId = candidate.trim();
      if (seen.has(ancId)) continue;
      seen.add(ancId);
      ids.push(ancId);
    }
  }
  return ids;
}

/**
 * Snapshot own + ancestor tool-scope state so callers reject in-flight requests
 * whenever scope boundaries change (e.g. `/personal`, project binding, target
 * switch, or corrupt state) without aborting on automatic recording toggles.
 */
export function toolPrivacySnapshot(dataDir, session, { primary = true, parentSession = null, connection = null } = {}) {
  return collectPrivacySessionIds(session, { primary, parentSession })
    .map((id) => privacyEntryFingerprint(dataDir, id, connection));
}

export function toolPrivacyChanged(before, after) {
  if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return true;
  for (let i = 0; i < before.length; i += 1) {
    const a = before[i];
    const b = after[i];
    if (
      a.id !== b.id
      || a.ok !== b.ok
      || a.destination !== b.destination
      || a.personalConfirmed !== b.personalConfirmed
      || a.targetPaused !== b.targetPaused
      || a.effectiveProject !== b.effectiveProject
    ) {
      return true;
    }
  }
  return false;
}

export function effectiveToolState(dataDir, session, { primary = true, parentSession = null, connection = null } = {}) {
  const id = typeof session === "string" && session.trim() ? session.trim() : "unknown";
  const ownDetail = readStateDetail(dataDir, id);
  if (!ownDetail.ok) return { ok: false, state: null, missing: false };
  if (primary !== false) return ownDetail;
  const ids = collectPrivacySessionIds(id, { primary: false, parentSession });
  const ancestors = ids.slice(1);
  if (!ancestors.length) return ownDetail;
  let merged = ownDetail.state;
  let inheritedAny = false;
  for (const ancId of ancestors) {
    const parentDetail = readStateDetail(dataDir, ancId);
    if (!parentDetail.ok) return { ok: false, state: null, missing: false };
    if (parentDetail.missing) continue;
    merged = mergePrivacyStates(merged, parentDetail.state, connection);
    inheritedAny = true;
  }
  if (!inheritedAny) return ownDetail;
  return { ok: true, missing: false, state: merged };
}

// The host normalizes the tool name and supplies only the session facts it
// observed. Recording switches (`upload` / `paused`) never block MCP tools;
// only corrupt state, scope isolation, target changes, and subagent role do.
export function toolDecision({ state, tool, args, own, connection, primary = true }) {
  if (tool === "everos_status") {
    if (primary === false) return { deny: PRIMARY_REQUIRED.everos_status };
    if (!state) return { local: true };
    const statusTargetPaused = Boolean(state.targetPaused || sessionBinding(state, connection) === "pause");
    return statusTargetPaused ? { local: true } : { manage: true };
  }
  if (!state) return { deny: `EverOS: session state is unreadable; memory tools are paused. Run ${COMMAND_PREFIX}off or ${COMMAND_PREFIX}on to reset it.` };
  const personal = state.destination === "personal";
  if (personal) {
    const deny = personalToolDenied(tool, args, state.personalConfirmed ? own : null);
    if (deny) return { deny };
  }
  const targetPaused = Boolean(state.targetPaused || sessionBinding(state, connection) === "pause");
  const isConnectionPicker = tool === "everos_join" && args?.code === "connections" && Object.keys(args).every(key => ["code", "language", "view"].includes(key));
  if (targetPaused && !isConnectionPicker) return { deny: switchHint };
  if (primary === false && !isSubagentAllowedTool(tool)) {
    return { deny: PRIMARY_REQUIRED[tool] ?? SUBAGENT_WRITE_DENY };
  }
  if (tool === "everos_join") {
    // The private join path owns its input; never route it through projectToolInput
    // or expose invitation codes as remote project tool arguments.
    return { manage: true };
  }
  return personal ? { personal: true } : { project: true };
}

export function authorizeTool(tool, args, session, config, _turn, { primary = true, parentSession = null } = {}) {
  const call = { tool, args, primary };
  const id = session || "unknown";
  const connection = connectionKey(config);
  const detail = effectiveToolState(config.dataDir, id, { primary, parentSession, connection });
  const state = detail.ok ? detail.state : null;
  const own = primary !== false && state?.destination === "personal" && state.personalConfirmed
    ? engineSessionIdFor(config.dataDir, id) : null;
  return toolDecision({ ...call, state, own, connection });
}
