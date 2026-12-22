#!/usr/bin/env node
import { captureEnabled } from "./lib/session-policy.js";
import { runHook } from "./lib/hook-io.js";
import { parseCommand } from "./lib/commands.js";
import { privateInput } from "./lib/private-input.js";
import { recall } from "./lib/recall.js";
import { readStateDetail, updateState } from "./lib/state.js";

runHook("beforeSubmitPrompt", async (input, ctx) => {
  const prompt = (input.prompt ?? "").trim();
  const turnId = input.generation_id ?? `cursor_${Date.now()}`;
  if (prompt && input.session_id && !parseCommand(prompt) && !privateInput(prompt)) {
    const detail = readStateDetail(ctx.config.dataDir, input.session_id);
    if (captureEnabled(detail)) {
      updateState(ctx.config.dataDir, input.session_id, {
        prompts: {
          ...detail.state.prompts,
          _lastPrompt: prompt,
          _lastGenerationId: turnId,
          _lastTurnTs: Date.now(),
        },
      });
    }
  }
  return recall({ ...input, prompt_id: input.prompt_id ?? turnId }, ctx);
});
