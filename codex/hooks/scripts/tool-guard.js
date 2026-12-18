#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHook } from "./lib/hook-io.js";
import { projectToolInput } from "./lib/project-tools.js";
import { joinUpdatedInput } from "./lib/join.js";
import { engineSessionIdFor, readStateDetail } from "./lib/state.js";
import { AGENT_NAME, COMMAND_PREFIX } from "./lib/constants.js";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// PreToolUse on the plugin's own MCP tools (hooks.json names them): with upload
// off for this session, the agent's call is refused here, before the bridge
// (mcp.js) sends its arguments to the engine. The bridge cannot tell sessions
// apart; the host hands this hook the session id.
const PERSONAL_TOOLS = new Set(["memory_search", "read", "raw_read", "memory_rule", "memory_rule_set"]);
const PAUSED_READS = new Set(["memory_search", "read", "raw_read", "board", "current", "wiki_index", "wiki_read", "wiki_search", "task_brief", "tasks", "inbox", "cards"]);
const concrete = (value) => value !== undefined && value !== null && value !== "";

/** A session filter can supply project context on the engine, even without project_id. */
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

runHook("PreToolUse", async (input, { config }) => {
  const tool = String(input.tool_name ?? "").replace(/^(?:mcp__plugin_everos_everos__|mcp__everos__)/, "");
  if (tool === "everos_status") return undefined;
  const hostSessionId = input.session_id ?? "unknown";
  const detail = readStateDetail(config.dataDir, hostSessionId);
  if (!detail.ok) return { deny: `EverOS: session state is unreadable; memory tools are paused. Run ${COMMAND_PREFIX}off or ${COMMAND_PREFIX}on to reset it.` };
  const state = detail.state;
  if (!state.upload) {
    if (!state.paused) {
      return { deny: `EverOS: upload is off for this session, so its memory tools are not used. The user can turn it on with ${COMMAND_PREFIX}on.` };
    }
    const turnId = input.prompt_id ?? input.turn_id;
    if (!input.session_id || !state.requestedRead || (turnId && turnId !== state.requestedRead) || !PAUSED_READS.has(tool)) {
      return { deny: "EverOS: recording is paused. Only an explicit request to read authorized content is allowed." };
    }
  }
  if (state.destination !== "personal") {
    const scope = projectToolInput(tool, input.tool_input, input.session_id, config, { requireExplicitWrite: AGENT_NAME === "codex" });
    if (scope.deny) return scope;
    const updatedInput = scope.updatedInput ?? joinUpdatedInput(tool, input.tool_input, input.cwd, PLUGIN_ROOT);
    if (!updatedInput) return undefined;
    // Codex PreToolUse applies updatedInput when paired with permissionDecision: "allow";
    // Claude Code omits permissionDecision so its normal tool approval policy still applies.
    return AGENT_NAME === "codex" ? { permissionDecision: "allow", updatedInput } : { updatedInput };
  }
  if (tool === "everos_join") {
    return { deny: "EverOS: this session is in personal mode; everos_join is disabled. Start a normal session to join a project." };
  }
  const args = input.tool_input && typeof input.tool_input === "object" && !Array.isArray(input.tool_input)
    ? input.tool_input : {};
  const ownSession = engineSessionIdFor(config.dataDir, hostSessionId);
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
  if (PERSONAL_TOOLS.has(tool) && !projectScope && !unsafeSearch && !unsafeRead && !unsafeRawRead && !unsafeRule && !unsafeRuleSet) return undefined;
  return { deny: `EverOS: this session is in personal mode. Project/team board and Collab tools, project overrides, rule listings, and arbitrary-id memory or session access are not allowed. Start a new session to work in a project.` };
});
