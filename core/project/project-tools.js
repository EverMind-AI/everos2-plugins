/** Resolve each call independently. One MCP process can serve several sessions. */
import { sessionBinding, switchHint } from "../memory/session-policy.js";
import { applyConnectionScope, connectionKey, readStateDetail, sessionIdFor } from "#everos/session-store";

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

export function projectToolInput(tool, args, sid, config, { requireExplicitWrite = false } = {}) {
  const search = tool === "memory_search";
  const audit = tool === "memory_audit";
  const setup = tool === "everos_project_init" || tool === "everos_connector";
  if (!sid || (!setup && !search && !audit && !TEAM.has(tool))) return {};
  const detail = readStateDetail(config.dataDir, sid);
  if (!detail.ok) return { deny: "EverOS: could not verify the calling session." };
  if (detail.state.targetPaused || sessionBinding(detail.state, connectionKey(config)) === "pause") return { deny: switchHint };
  if ((search || audit) && (!args?.project_id || args.project_id === "*" || Array.isArray(args.project_id))) return {};
  const hasRefs = Array.isArray(args?.refs) ? args.refs.length > 0 : Boolean(args?.refs);
  if (tool === "read" && !hasRefs && isPersonalReadRef(args?.ref)) return {};
  const { state } = applyConnectionScope(detail.state, connectionKey(config));
  // Explicit reads have their own server-side authorization. Never attach the
  // current conversation ID to a request for another project's content.
  const scope = state.destination === "project" ? state.boundProject?.id : state.project?.id;
  const explicit = typeof args?.project_id === "string" && args.project_id.trim() &&
    !["current","*"].includes(args.project_id);
  if (state.destination !== "personal" && explicit && args.project_id !== scope &&
      !setup && !audit && !WRITES.has(tool) && !args.session && !args.caller_session_id) return {};
  if (state.destination === "personal" || (!setup && state.destination !== "project" && state.project === null)) {
    return { deny: "EverOS: this session has no team project. Start a project session to use team tools." };
  }
  // Manual bindings predate the automatic project cache. Match upload and recall.
  const project = state.destination === "project" ? state.boundProject?.id : state.project?.id;
  if (state.destination === "project" && !project) {
    return { deny: "EverOS: this session needs a project binding. Refresh the session." };
  }
  // The parameter-free project directory is metadata from /me. Listing
  // connectors, changing them and project writes still require the binding.
  if (tool === "everos_connector" && args?.action === "list" && Object.keys(args).length === 1) return {};
  // After a restart the original project may be the only remaining pin.
  // Use it to constrain setup, never to infer a new write destination.
  if (setup) {
    const pinned = project ?? state.initialProject;
    return !pinned || args?.project_id === pinned ? {} : { deny: "Use the current project_id=" + pinned + " or start a new session." };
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
  const session = state.engineSessionId || sessionIdFor(sid);
  const field = search ? "caller_session_id" : "session";
  if ((target && target !== "current" && target !== project) || (args?.[field] && args[field] !== session)) {
    return { deny: "EverOS: the requested project or session differs from this conversation. Check the destination." };
  }
  if (args?.[field] === session && (target === project || (!target && !search))) return {};
  // Some hosts only support rewriting a tool call by approving it. Never
  // implicitly approve a write: let the host review the correctly scoped call.
  if (requireExplicitWrite && WRITES.has(tool)) {
    return { deny: `EverOS: retry this write with project_id=${project} and session=${session} for this conversation.` };
  }
  return { updatedInput: { ...args, project_id: project, [field]: session } };
}
