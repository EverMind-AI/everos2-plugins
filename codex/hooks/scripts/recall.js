#!/usr/bin/env node
import { runHook } from "./lib/hook-io.js";
import { recall } from "./lib/recall.js";
import { rememberPrompt } from "./lib/state.js";
import { parseCommand, setupRequest } from "./lib/command-input.js";
import { privateInput } from "./lib/private-input.js";

runHook("UserPromptSubmit", async (input, ctx) => {
  // Destination commands must be able to refuse without any state mutation.
  // Transcript conversion also recognizes commands when backfilling history.
  if (parseCommand(input.prompt) || privateInput(input.prompt) || setupRequest(input.prompt)) return recall(input, ctx);
  // Before anything that can fail or return early: the host is telling us what
  // the user typed, and capture has no other way to know. Codex stamps its own
  // scaffolding with the same turn_id and the same role, so without this the
  // Stop hook cannot tell the user's words from the host's.
  rememberPrompt(ctx.config.dataDir, input.session_id ?? "unknown", input.turn_id, input.prompt ?? "");
  return recall(input, ctx);
});
