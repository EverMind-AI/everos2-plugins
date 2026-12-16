#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHook } from "./lib/hook-io.js";
import { joinUpdatedInput } from "./lib/join.js";
import { checkToolAllowed, isEverosToolName, normalizeToolName } from "./lib/tool-guard-core.js";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

runHook("PreToolUse", async (input, { config }) => {
  const name = String(input.tool_name ?? "");
  if (!isEverosToolName(name)) return undefined;
  const deny = checkToolAllowed(name, input.tool_input, input.session_id, config);
  if (deny) return { deny };
  const updatedInput = joinUpdatedInput(normalizeToolName(name), input.tool_input, input.explicit_cwd, PLUGIN_ROOT);
  return updatedInput ? { updatedInput } : undefined;
});
