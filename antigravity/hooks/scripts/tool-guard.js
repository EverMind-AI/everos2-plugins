#!/usr/bin/env node
import { runHook } from "./lib/hook-io.js";
import { checkToolAllowed, isEverosToolName } from "./lib/tool-guard-core.js";

runHook("PreToolUse", async (input, { config }) => {
  const name = String(input.tool_name ?? "");
  if (!isEverosToolName(name)) return undefined;
  const deny = checkToolAllowed(name, input.tool_input, input.session_id, config);
  return deny ? { deny } : undefined;
});
