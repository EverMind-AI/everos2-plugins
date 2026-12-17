import { engineSessionIdFor, readStateDetail } from "./state.js";
import { COMMAND_PREFIX } from "./constants.js";

const PERSONAL_TOOLS = new Set(["memory_search", "read", "raw_read", "memory_rule", "memory_rule_set", "everos_status"]);
const ALWAYS_ALLOWED = new Set(["everos_status"]);
const LOCAL_EVEROS_TOOLS = new Set(["everos_join", "everos_status", "everos_project_init", "everos_connector"]);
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

export const EVEROS_TOOL_PREFIX =
  /^(?:mcp__plugin_everos_everos__|mcp__everos__|mcp_everos_everos_(?!(?:join|status|project_init|connector)$)|mcp_everos_|mcp:everos:|everos_everos\/|everos\/|everos__|everos:)/i;

export function isEverosToolName(rawName) {
  const name = String(rawName ?? "");
  return EVEROS_TOOL_PREFIX.test(name) || /^everos_/i.test(name);
}

export function normalizeToolName(rawName) {
  const stripped = String(rawName ?? "").replace(EVEROS_TOOL_PREFIX, "");
  if (/^everos_/i.test(stripped) && !LOCAL_EVEROS_TOOLS.has(stripped.toLowerCase())) {
    return stripped.slice("everos_".length);
  }
  return stripped;
}

/**
 * Check whether an EverOS tool invocation is permitted under this session's
 * upload and destination (auto/project/personal) settings.
 * Returns `null` when allowed, or a plain-English denial reason string.
 */
export function checkToolAllowed(rawToolName, rawInput, hostSessionId, config) {
  const tool = normalizeToolName(rawToolName);
  if (ALWAYS_ALLOWED.has(tool)) return null;
  const detail = readStateDetail(config.dataDir, hostSessionId || "unknown");
  if (!detail.ok) {
    return `EverOS: session state is unreadable; uploading and memory tools are paused for safety. Run ${COMMAND_PREFIX}off or ${COMMAND_PREFIX}on to reset this session's state.`;
  }
  const state = detail.state;
  if (!state.upload) {
    return `EverOS: upload is off for this session, so its memory tools are not used. The user can turn it on with ${COMMAND_PREFIX}on.`;
  }
  if (state.destination !== "personal") return null;
  if (tool === "everos_join") {
    return "EverOS: this session is in personal mode; everos_join is disabled. Start a normal session to join a project.";
  }
  const args = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
  const ownSession = engineSessionIdFor(config.dataDir, hostSessionId || "unknown");
  const confirmedOwn = state.personalConfirmed ? ownSession : null;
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
    || (concrete(args.scope_kind) && args.scope_kind !== "subject" && !(args.scope_kind === "session" && confirmedOwn && args.scope_id === confirmedOwn))
    || (args.scope_kind === "subject" && concrete(args.scope_id))
    || (!concrete(args.scope_kind) && concrete(args.scope_id))
  );
  const unsafeRuleSet = tool === "memory_rule_set" && (
    concrete(args.rule_id)
    || (concrete(args.scope_kind) && args.scope_kind !== "subject" && !(args.scope_kind === "session" && confirmedOwn && args.scope_id === confirmedOwn))
    || (args.scope_kind === "subject" && concrete(args.scope_id))
    || (!concrete(args.scope_kind) && concrete(args.scope_id))
  );
  if (PERSONAL_TOOLS.has(tool) && !projectScope && !unsafeSearch && !unsafeRead && !unsafeRawRead && !unsafeRule && !unsafeRuleSet) return null;
  return "EverOS: this session is in personal mode. Project/team board and Collab tools, project overrides, rule listings, and arbitrary-id memory or session access are not allowed. Start a new session to work in a project.";
}
