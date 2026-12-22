#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHook } from "./lib/hook-io.js";
import { projectToolInput } from "./lib/project-tools.js";
import { joinUpdatedInput } from "./lib/join-input.js";
import { checkToolAllowed, isEverosToolName, normalizeToolName } from "./lib/tool-guard-core.js";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

runHook("preToolUse", async (input, { config }) => {
  const name = String(input.tool_name ?? "");
  if (!isEverosToolName(name)) return undefined;
  const deny = checkToolAllowed(name, input.tool_input, input.session_id, config);
  if (deny) return { deny };
  const scope = projectToolInput(normalizeToolName(name), input.tool_input, input.session_id, config, { requireExplicitWrite: true });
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
  const updatedInput = scope.updatedInput ?? joinUpdatedInput(normalizeToolName(name), input.tool_input, input.explicit_cwd, PLUGIN_ROOT);
  return updatedInput ? { updatedInput } : undefined;
});
