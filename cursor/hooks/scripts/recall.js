#!/usr/bin/env node
import { runHook } from "./lib/hook-io.js";
import { parseCommand } from "./lib/commands.js";
import { recall } from "./lib/recall.js";
import { readState, updateState } from "./lib/state.js";

runHook("beforeSubmitPrompt", async (input, ctx) => {
  const prompt = (input.prompt ?? "").trim();
  if (prompt && input.session_id && !parseCommand(prompt)) {
    const state = readState(ctx.config.dataDir, input.session_id);
    if (state.upload) {
      updateState(ctx.config.dataDir, input.session_id, {
        prompts: {
          ...state.prompts,
          _lastPrompt: prompt,
          _lastGenerationId: input.generation_id ?? String(Date.now()),
          _lastTurnTs: Date.now(),
        },
      });
    }
  }
  return recall(input, ctx);
});
