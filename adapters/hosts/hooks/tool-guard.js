#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHook } from "./hook-io.js";
import { authorizeTool } from "../../../core/tools/tool-access.js";
import { projectToolInput } from "../../../core/project/project-tools.js";
import { joinUpdatedInput } from "../common/join-input.js";
import { mcpClient } from "../mcp/mcp-client.js";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// PreToolUse on the plugin's own MCP tools (hooks.json names them): with upload
// off for this session, the agent's call is refused here, before the bridge
// (mcp.js) sends its arguments to the engine. The bridge cannot tell sessions
// apart; the host hands this hook the session id.
runHook("PreToolUse", async (input, { config }) => {
  const tool = String(input.tool_name ?? "").replace(/^(?:mcp__plugin_everos_everos__|mcp__everos__)/, "");
  const access = authorizeTool(tool, input.tool_input, input.session_id, config, input.prompt_id ?? input.turn_id);
  if (access.deny) return { deny: access.deny };
  if (access.project) {
    const scope = projectToolInput(tool, input.tool_input, input.session_id, config, { requireExplicitWrite: !!mcpClient.requiresExplicitWrite });
    if (scope.deny) return scope;
    const updatedInput = scope.updatedInput ?? joinUpdatedInput(tool, input.tool_input, input.cwd, PLUGIN_ROOT);
    if (!updatedInput) return undefined;
    // Preserve the host's normal approval policy unless its adapter
    // requires an explicit decision for a validated input rewrite.
    return mcpClient.formatUpdatedInput?.(updatedInput) ?? { updatedInput };
  }
});
