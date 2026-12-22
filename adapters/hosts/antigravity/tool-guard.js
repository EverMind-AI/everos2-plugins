#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHook } from "./hook-io.js";
import { projectToolInput } from "../../../core/project/project-tools.js";
import { joinUpdatedInput } from "../common/join-input.js";
import { checkToolAllowed, isEverosToolName, normalizeToolName } from "../generic/tool-guard-core.js";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

runHook("PreToolUse", async (input, { config }) => {
  const name = String(input.tool_name ?? "");
  if (!isEverosToolName(name)) return undefined;
  const deny = checkToolAllowed(name, input.tool_input, input.session_id, config);
  if (deny) return { deny };
  const scope = projectToolInput(normalizeToolName(name), input.tool_input, input.session_id, config, { requireExplicitWrite: true });
  if (scope.deny) return scope;
  const updatedInput = scope.updatedInput ?? joinUpdatedInput(normalizeToolName(name), input.tool_input, input.explicit_cwd, PLUGIN_ROOT);
  return updatedInput ? { updatedInput } : undefined;
});
