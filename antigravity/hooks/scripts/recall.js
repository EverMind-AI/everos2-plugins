#!/usr/bin/env node
import { recordingEnabled, captureEnabled } from "./lib/session-policy.js";
import crypto from "node:crypto";
import { runHook } from "./lib/hook-io.js";
import { parseCommand } from "./lib/commands.js";
import { privateInput } from "./lib/private-input.js";
import { recall } from "./lib/recall.js";
import { readStateDetail, mutateState } from "./lib/state.js";

/**
 * Antigravity fires PreInvocation before every model call inside a turn (not
 * just once per user prompt): `invocationNum` is `0` (or omitted in proto3
 * JSON) at turn start, then `1`, `2`, ... after tool calls while
 * `initialNumSteps` increases. Gate turn-level recall on `invocationNum === 0`,
 * and also deduplicate by hashing `lastUserInput` + `initialNumSteps` so
 * retries at the same step never double-search.
 */
runHook("PreInvocation", async (input, ctx) => {
  const sessionId = input.session_id ?? "unknown";
  const prompt = String(input.prompt ?? "").trim();
  if (!prompt) return undefined;

  const invNum = input.invocationNum;
  if (typeof invNum === "number" && Number.isFinite(invNum) && invNum > 0) {
    ctx.debug(`PreInvocation: skipping follow-up model call inside turn (invocationNum=${invNum})`);
    return undefined;
  }

  const isCommand = Boolean(parseCommand(prompt));
  if (isCommand || privateInput(prompt)) return recall(input, ctx);

  const detail = readStateDetail(ctx.config.dataDir, sessionId);
  if (!captureEnabled(detail)) return recall(input, ctx);

  const stepMarker = input.initialNumSteps ?? input.stepIdx ?? "";
  const turnSig = crypto.createHash("sha256").update(`${stepMarker}:${prompt}`).digest("hex").slice(0, 16);

  let duplicate = false;
  const saved = mutateState(ctx.config.dataDir, sessionId, (cur) => {
    if (!recordingEnabled(cur)) return null;
    if (cur.prompts?._lastRecalledSig === turnSig) {
      duplicate = true;
      return null;
    }
    return {
      ...cur,
      prompts: { ...cur.prompts, _lastRecalledSig: turnSig, _lastPrompt: prompt, _lastTurnTs: Date.now() },
    };
  });
  if (duplicate) {
    ctx.debug(`PreInvocation: skipping duplicate recall for same user turn (${turnSig})`);
    return undefined;
  }
  if (!saved.ok) {
    ctx.debug("PreInvocation: state lock/write unavailable; continuing without caching turn signature");
  }
  return recall({ ...input, turn_id: input.turn_id ?? turnSig }, ctx);
});
