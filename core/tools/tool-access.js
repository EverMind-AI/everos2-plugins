import { sessionBinding, switchHint } from "../memory/session-policy.js";
import { engineSessionIdFor, readStateDetail, connectionKey } from "#everos/session-store";
import { COMMAND_PREFIX, SESSION_CONTROLS } from "../../ports/constants.js";

const PERSONAL_TOOLS = new Set(["memory_search", "read", "raw_read", "memory_rule", "memory_rule_set"]);
const PAUSED_READS = new Set(["memory_search", "read", "raw_read", "board", "current", "wiki_index", "wiki_read", "wiki_search", "task_brief", "tasks", "inbox", "cards"]);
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

export function canReadWhilePaused(state, tool, session, turn) {
  return Boolean(state.paused && session && state.requestedRead &&
    typeof turn === "string" && turn.trim() && turn === state.requestedRead && PAUSED_READS.has(tool));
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

// The host normalizes the tool name and supplies only the session and turn
// it observed. A missing capability can never turn a full stop into a pause.
export function toolDecision({ state, tool, args, session, turn, sessionControls, own, connection }) {
  if (tool === "everos_status") return { local: true };
  if (!state) return { deny: `EverOS: session state is unreadable; memory tools are paused. Run ${COMMAND_PREFIX}off or ${COMMAND_PREFIX}on to reset it.` };
  if (!state.upload) {
    if (!sessionControls || !state.paused) {
      return { deny: `EverOS: upload is off for this session, so its memory tools are not used. The user can turn it on with ${COMMAND_PREFIX}on.` };
    }
    if (!canReadWhilePaused(state, tool, session, turn)) {
      return { deny: "EverOS: recording is paused. Only an explicit request to read authorized content is allowed." };
    }
  }
  const personal = state.destination === "personal";
  if (personal) {
    const deny = personalToolDenied(tool, args, state.personalConfirmed ? own : null);
    if (deny) return { deny };
  }
  if (state.targetPaused || sessionBinding(state, connection) === "pause") {
    // A local picker can restore the original target. No other join input
    // may reach redemption from a conversation on a previous target.
    if (tool === "everos_join" &&
        args?.code === "connections" && Object.keys(args).length === 1) return { manage: true };
    return { deny: switchHint };
  }
  return personal ? { personal: true } : { project: true };
}

export function authorizeTool(tool, args, session, config, turn) {
  const call = { tool, args, session, turn, sessionControls: SESSION_CONTROLS };
  if (tool === "everos_status") return toolDecision(call);
  const id = session || "unknown";
  const detail = readStateDetail(config.dataDir, id);
  const state = detail.ok ? detail.state : null;
  const own = state?.destination === "personal" && state.personalConfirmed
    ? engineSessionIdFor(config.dataDir, id) : null;
  return toolDecision({ ...call, state, own, connection:connectionKey(config) });
}
