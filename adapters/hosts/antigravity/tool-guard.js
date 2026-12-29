#!/usr/bin/env node
/**
 * INVARIANT: Recording switches (`/off`, pause, `outside_projects`, `project_ids`)
 * govern automatic hook recall/capture ONLY — never block MCP tools here based on
 * session upload or pause flags. MCP tools are restricted solely by scope isolation
 * (bound project / `/personal`) and real-time server ACL.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionEvent } from "#everos/host-input";
import { inspectParentConversation, runHook } from "./hook-io.js";
import { projectToolInput } from "../../../core/project/project-tools.js";
import { guardHandoff } from "./new-chat.js";
import { joinUpdatedInput } from "../common/join-input.js";
import { checkToolAllowed, isEverosToolName, isSubagentAllowedTool, normalizeToolName } from "../generic/tool-guard-core.js";
import { recordSubagentBridgeCall } from "#everos/session-store";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function unresolvedToolReason(errorReason) {
  return errorReason === "sqlite_unavailable"
    ? "EverOS: could not verify session identity because SQLite is unavailable on Node < 22 (install sqlite3/python3 or upgrade to Node 22+)."
    : "EverOS: could not verify session identity from the host database; memory tools are paused.";
}

runHook("PreToolUse", async (input, { config }) => {
  const name = String(input.tool_name ?? "");
  if (!isEverosToolName(name)) return undefined;
  const ev = sessionEvent(input);
  let primary = ev.primary;
  let parentSession = ev.parentSessionId;
  const normalized = normalizeToolName(name);
  const info = inspectParentConversation(input);
  if (info.chain?.length) {
    primary = false;
    parentSession = info.chain;
  } else if (info.unresolved) {
    return { deny: unresolvedToolReason(info.errorReason) };
  }
  const deny = checkToolAllowed(name, input.tool_input, input.session_id, config, { primary, parentSession });
  if (deny) return { deny };
  if (primary === false && info.unresolvedParents && isSubagentAllowedTool(name)) {
    return {
      deny: info.errorReason === "sqlite_unavailable"
        ? unresolvedToolReason("sqlite_unavailable")
        : "EverOS: could not verify parent session privacy; memory tools are paused.",
    };
  }
  const scope = projectToolInput(normalized, input.tool_input, input.session_id, config, {
    requireExplicitWrite: true, primary, parentSession,
  });
  if (scope.deny) return scope;
  const handoff = await guardHandoff(input, config, normalized);
  if (handoff) return handoff;
  const updatedInput = scope.updatedInput ?? joinUpdatedInput(normalized, input.tool_input, input.explicit_cwd, PLUGIN_ROOT);
  if (input.session_id && input.session_id !== "unknown") {
    recordSubagentBridgeCall(config.dataDir, {
      session: input.session_id,
      primary: primary !== false,
      tool: normalized,
      args: updatedInput ?? input.tool_input,
      parentSession: primary === false ? parentSession : null,
    });
  }
  return updatedInput ? { updatedInput } : undefined;
});
