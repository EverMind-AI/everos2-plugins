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
import { runHook } from "./hook-io.js";
import { guardHandoff } from "./new-chat.js";
import { projectToolInput } from "../../../core/project/project-tools.js";
import { joinUpdatedInput } from "../common/join-input.js";
import { checkToolAllowed, isEverosToolName, normalizeToolName } from "../generic/tool-guard-core.js";
import { recordSubagentBridgeCall } from "#everos/session-store";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

runHook("preToolUse", async (input, { config }) => {
  const name = String(input.tool_name ?? "");
  if (!isEverosToolName(name)) return undefined;
  const ev = sessionEvent(input);
  const normalized = normalizeToolName(name);
  // TODO: inherit parent session privacy automatically if Cursor exposes a
  // parent conversation ID on subagent preToolUse/beforeMCPExecution hooks.
  const deny = checkToolAllowed(name, input.tool_input, input.session_id, config, {
    primary: ev.primary, parentSession: ev.parentSessionId,
  });
  if (deny) return { deny };
  const handoff = await guardHandoff(input, config, normalized);
  if (handoff) return handoff;
  const scope = projectToolInput(normalized, input.tool_input, input.session_id, config, {
    requireExplicitWrite: true, primary: ev.primary, parentSession: ev.parentSessionId,
  });
  if (scope.deny) return scope;
  if (scope.updatedInput && input.hook_event_name === "beforeMCPExecution") {
    const { project_id, session, caller_session_id } = scope.updatedInput;
    const sessionPart = session
      ? ` and session=${session}`
      : caller_session_id
        ? ` and caller_session_id=${caller_session_id}`
        : "";
    return { deny: `EverOS: retry with project_id=${project_id}${sessionPart} for this conversation.` };
  }
  const updatedInput = scope.updatedInput
    ?? (input.hook_event_name === "beforeMCPExecution"
      ? null
      : joinUpdatedInput(normalized, input.tool_input, input.explicit_cwd, PLUGIN_ROOT));
  if (input.session_id && input.session_id !== "unknown") {
    recordSubagentBridgeCall(config.dataDir, {
      session: input.session_id,
      primary: ev.primary !== false,
      tool: normalized,
      args: updatedInput ?? input.tool_input,
      parentSession: ev.primary === false ? ev.parentSessionId : null,
      hookEvent: input.hook_event_name || "preToolUse",
      dedupeFromEvent: input.hook_event_name === "beforeMCPExecution" ? "preToolUse" : null,
      dedupeMs: input.hook_event_name === "beforeMCPExecution" ? 4 * 60 * 1000 : 0,
    });
  }
  return updatedInput ? { updatedInput } : undefined;
});
