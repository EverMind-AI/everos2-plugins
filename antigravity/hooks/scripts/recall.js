#!/usr/bin/env node
import crypto from "node:crypto";
import { runHook } from "./lib/hook-io.js";
import { parseCommand } from "./lib/commands.js";
import { recall } from "./lib/recall.js";
import { readState, updateState } from "./lib/state.js";

/**
 * Antigravity fires PreInvocation before every model call inside a turn (not
 * just once per user prompt). Deduplicate by hashing `lastUserInput` +
 * `initialNumSteps` so we recall once per new user prompt and never spam the
 * conversation trajectory on multi-tool loops.
 */
runHook("PreInvocation", async (input, ctx) => {
  const sessionId = input.session_id ?? "unknown";
  const prompt = String(input.prompt ?? "").trim();
  if (!prompt) return undefined;

  const isCommand = Boolean(parseCommand(prompt));
  if (isCommand) return recall(input, ctx);

  const state = readState(ctx.config.dataDir, sessionId);
  if (!state.upload) return recall(input, ctx);

  const stepMarker = input.initialNumSteps ?? input.stepIdx ?? "";
  const turnSig = crypto.createHash("sha256").update(`${stepMarker}:${prompt}`).digest("hex").slice(0, 16);

  if (state.prompts?._lastRecalledSig === turnSig) {
    ctx.debug(`PreInvocation: skipping duplicate recall for same user turn (${turnSig})`);
    return undefined;
  }
  updateState(ctx.config.dataDir, sessionId, {
    prompts: { ...state.prompts, _lastRecalledSig: turnSig, _lastPrompt: prompt, _lastTurnTs: Date.now() },
  });
  return recall(input, ctx);
});
