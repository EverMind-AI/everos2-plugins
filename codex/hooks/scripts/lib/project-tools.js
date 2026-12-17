/** Resolve each call independently. One MCP process can serve several sessions. */
import { applyConnectionScope, connectionKey, readStateDetail, sessionIdFor } from "./state.js";

const TEAM = new Set(["read", "board", "current", "decide", "push", "wiki_create", "task", "task_create", "task_update",
  "task_handoff", "task_deliver", "tasks", "task_brief", "navigation", "wiki_index", "wiki_read",
  "wiki_search", "search", "source", "retract", "resolve", "cards", "inbox"]);
const WRITES = new Set(["decide", "push", "wiki_create", "task", "task_create", "task_update", "task_handoff", "task_deliver", "resolve", "retract"]);
const isPersonalReadRef = (ref) => typeof ref === "string" && /^\s*(?:memory|session)\s*:/i.test(ref);

export function projectToolInput(tool, args, sid, config, { requireExplicitWrite = false } = {}) {
  const search = tool === "memory_search";
  const audit = tool === "memory_audit";
  const setup = tool === "everos_project_init" || tool === "everos_connector";
  if (!sid || (!setup && !search && !audit && !TEAM.has(tool))) return {};
  if ((search || audit) && (!args?.project_id || args.project_id === "*" || Array.isArray(args.project_id))) return {};
  const hasRefs = Array.isArray(args?.refs) ? args.refs.length > 0 : Boolean(args?.refs);
  if (tool === "read" && !hasRefs && isPersonalReadRef(args?.ref)) return {};
  const detail = readStateDetail(config.dataDir, sid);
  if (!detail.ok) return { deny: "EverOS: could not verify the calling session." };
  const { state } = applyConnectionScope(detail.state, connectionKey(config));
  if (state.destination === "personal" || (!setup && state.destination !== "project" && state.project === null)) {
    return { deny: "EverOS: this session has no team project. Start a project session to use team tools." };
  }
  // Manual bindings predate the automatic project cache. Match upload and recall.
  const project = state.destination === "project" ? state.boundProject?.id : state.project?.id;
  if (state.destination === "project" && !project) {
    return { deny: "EverOS: this session needs a project binding. Refresh the session." };
  }
  if (!project) return {};
  if (setup) return args?.project_id === project ? {} : { deny: "Use the current project_id=" + project + " or start a new session." };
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
