/**
 * INVARIANT: Recording switches (`/off`, pause, `outside_projects`, `project_ids`)
 * govern automatic hook recall/capture ONLY — never block MCP tools here based on
 * `state.upload` or `state.paused`. MCP tools are restricted solely by scope isolation
 * (bound project / `/personal`) and real-time server ACL.
 */
/** Resolve each call independently. One MCP process can serve several sessions. */
import { sessionBinding, switchHint } from "../memory/session-policy.js";
import { effectiveToolState, projectScopeFor } from "../tools/tool-access.js";
import { connectionKey, sessionIdFor } from "#everos/session-store";

const TEAM = new Set(["read", "board", "current", "decide", "push", "wiki_create", "task", "task_create", "task_update",
  "task_handoff", "task_deliver", "tasks", "task_brief", "navigation", "wiki_index", "wiki_read",
  "wiki_search", "search", "source", "retract", "resolve", "cards", "inbox"]);
const WRITES = new Set(["decide", "push", "wiki_create", "task", "task_create", "task_update", "task_handoff", "task_deliver", "resolve", "retract"]);
const isPersonalReadRef = (ref) => typeof ref === "string" && /^\s*(?:memory|session)\s*:/i.test(ref);

export function projectRead(tool, args) {
  if (tool === "read") {
    return !isPersonalReadRef(args?.ref) && (!args?.refs ||
      (Array.isArray(args.refs) && !args.refs.some(isPersonalReadRef)));
  }
  return ["board","current","navigation","wiki_index","wiki_read","wiki_search","tasks","search","memory_search"].includes(tool);
}

export function projectToolInput(tool, args, sid, config, { requireExplicitWrite = false, primary = true, parentSession = null } = {}) {
  if (primary === false && (args?.session || args?.caller_session_id)) {
    return { deny: "EverOS: the requested project or session differs from this conversation. Check the destination." };
  }
  const search = tool === "memory_search";
  const audit = tool === "memory_audit";
  const setup = tool === "everos_project_init" || tool === "everos_connector";
  if (!sid || (!setup && !search && !audit && !TEAM.has(tool))) return {};
  const connKey = connectionKey(config);
  const resolved = effectiveToolState(config.dataDir, sid, { primary, parentSession, connection: connKey });
  if (!resolved.ok) return { deny: "EverOS: could not verify the calling session." };
  if (resolved.state.targetPaused || sessionBinding(resolved.state, connKey) === "pause") return { deny: switchHint };
  if ((search || audit) && (!args?.project_id || args.project_id === "*" || Array.isArray(args.project_id))) return {};
  const hasRefs = Array.isArray(args?.refs) ? args.refs.length > 0 : Boolean(args?.refs);
  if (tool === "read" && !hasRefs && isPersonalReadRef(args?.ref)) return {};
  const state = projectScopeFor(resolved.state, connKey);
  // Explicit reads have their own server-side authorization. Never attach the
  // current conversation ID to a request for another project's content.
  const project = state.destination === "project"
    ? state.boundProject?.id
    : (state.project === null ? null : (state.project?.id ?? state.initialProject));
  const explicit = typeof args?.project_id === "string" && args.project_id.trim() &&
    !["current","*"].includes(args.project_id);
  if (state.destination !== "personal" && explicit && args.project_id !== project &&
      !setup && !audit && !WRITES.has(tool) && !args.session && !args.caller_session_id) return {};
  const knownNoProject = state.project === null || (state.project === undefined && state.initialProject === null);
  if (state.destination === "personal" || (!setup && state.destination !== "project" && knownNoProject)) {
    return { deny: "EverOS: this session has no team project. Start a project session to use team tools." };
  }
  // Manual bindings predate the automatic project cache. Match upload and recall.
  if (state.destination === "project" && !project) {
    return { deny: "EverOS: this session needs a project binding. Refresh the session." };
  }
  // The parameter-free project directory is metadata from /me. Listing
  // connectors, changing them and project writes still require the binding.
  if (tool === "everos_connector" && args?.action === "list" && Object.keys(args).length === 1) return {};
  // After a restart the original project may be the only remaining pin.
  // Use it to constrain setup, never to infer a new write destination.
  if (setup) {
    return !project || args?.project_id === project ? {} : { deny: "Use the current project_id=" + project + " or start a new session." };
  }
  if (!project) return {};
  const target = args?.project_id;
  if (audit) {
    if (target && target !== "current" && target !== project) {
      return { deny: "EverOS: the requested project or session differs from this conversation. Check the destination." };
    }
    if (target === project) return {};
    return { updatedInput: { ...args, project_id: project } };
  }
  const field = search ? "caller_session_id" : "session";
  if (primary === false) {
    if ((target && target !== "current" && target !== project) || Boolean(args?.[field])) {
      return { deny: "EverOS: the requested project or session differs from this conversation. Check the destination." };
    }
    if (target === project) return {};
    return { updatedInput: { ...args, project_id: project } };
  }
  const session = state.engineSessionId || sessionIdFor(sid);
  if ((target && target !== "current" && target !== project) || (args?.[field] && args[field] !== session)) {
    return { deny: "EverOS: the requested project or session differs from this conversation. Check the destination." };
  }
  const hasRemoteSession = Boolean(state.wrote || state.hasEngineTurns || state.autoConfirmed || state.opened);
  if (state.upload === false && !hasRemoteSession) {
    // An off session that has never opened an engine session must still pin
    // `project_id`, without attaching a nonexistent `session` / `caller_session_id`
    // that would trigger 404 or open an unwanted recording session.
    if (target === project && !args?.[field]) return {};
    if (requireExplicitWrite && WRITES.has(tool)) {
      return { deny: `EverOS: retry this write with project_id=${project} for this conversation.` };
    }
    const { [field]: _omit, ...rest } = args ?? {};
    return { updatedInput: { ...rest, project_id: project } };
  }
  if (args?.[field] === session && (target === project || (!target && !search))) return {};
  // Some hosts only support rewriting a tool call by approving it. Never
  // implicitly approve a write: let the host review the correctly scoped call.
  if (requireExplicitWrite && WRITES.has(tool)) {
    return { deny: `EverOS: retry this write with project_id=${project} and session=${session} for this conversation.` };
  }
  return { updatedInput: { ...args, project_id: project, [field]: session } };
}
