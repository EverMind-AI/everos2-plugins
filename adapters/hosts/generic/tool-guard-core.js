/**
 * INVARIANT: Recording switches (`/off`, pause, `outside_projects`, `project_ids`)
 * govern automatic hook recall/capture ONLY — never block MCP tools here based on
 * session recording flags (`upload` or `paused`). MCP tools are restricted solely
 * by scope isolation (bound project / `/personal`) and real-time server ACL.
 */
import {
  authorizeTool,
  isPrimaryRequiredTool as corePrimaryRequiredTool,
  isSubagentAllowedTool as coreSubagentAllowedTool,
} from "../../../core/tools/tool-access.js";

const LOCAL_EVEROS_TOOLS = new Set(["everos_join", "everos_status", "everos_project_init", "everos_connector", "everos_session_project", "everos_recording_settings", "everos_project_history"]);

export const EVEROS_TOOL_PREFIX =
  /^(?:mcp__plugin_everos_everos__|mcp__everos__|mcp_everos_everos_(?!(?:join|status|project_init|connector|session_project|recording_settings|project_history)$)|mcp_everos_|mcp:everos:|everos_everos\/|everos\/|everos__|everos:)/i;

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

export function isSubagentAllowedTool(rawName) {
  return coreSubagentAllowedTool(normalizeToolName(rawName));
}

export function isPrimaryRequiredTool(rawName) {
  return corePrimaryRequiredTool(normalizeToolName(rawName));
}

/**
 * Check whether an EverOS tool invocation is permitted under this session's
 * scope isolation (auto/project/personal, target binding, and subagent role).
 * Returns `null` when allowed, or a plain-English denial reason string.
 */
export function checkToolAllowed(rawToolName, rawInput, hostSessionId, config, { primary = true, parentSession = null } = {}) {
  return authorizeTool(normalizeToolName(rawToolName), rawInput, hostSessionId, config, undefined, { primary, parentSession }).deny ?? null;
}
