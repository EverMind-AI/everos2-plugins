#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { recordingEnabled, captureEnabled } from "../../../core/memory/session-policy.js";
import { sessionEvent } from "#everos/host-input";
import crypto from "node:crypto";
import { runHook } from "./hook-io.js";
import { parseHandoffPrompt } from "../../../core/tools/notice.js";
import { openHandoff } from "./new-chat.js";
import { parseCommand } from "../../../core/tools/commands.js";
import { invitationForAssistant, privateInput } from "../../../core/onboarding/private-input.js";
import { recall } from "../../../core/memory/recall.js";
import { readStateDetail, mutateState } from "#everos/session-store";

function unresolvedMessage(errorReason) {
  return errorReason === "sqlite_unavailable"
    ? "EverOS: could not verify session identity because SQLite is unavailable on Node < 22 (install sqlite3/python3 or upgrade to Node 22+)."
    : "EverOS: could not verify session identity from the host database; memory commands are paused.";
}

/**
 * Antigravity fires PreInvocation before every model call inside a turn (not
 * just once per user prompt): `invocationNum` is `0` (or omitted in proto3
 * JSON) at turn start, then `1`, `2`, ... after tool calls while
 * `initialNumSteps` increases. Gate turn-level recall on `invocationNum === 0`,
 * and also deduplicate by hashing `lastUserInput` + `initialNumSteps` so
 * retries at the same step never double-search.
 */
runHook("PreInvocation", async (input, ctx) => {
  const prompt = String(input.prompt ?? "").trim();
  const invNum = input.invocationNum;
  if (typeof invNum === "number" && Number.isFinite(invNum) && invNum > 0) {
    ctx.debug(`PreInvocation: skipping follow-up model call inside turn (invocationNum=${invNum})`);
    return undefined;
  }
  const cmd = prompt ? parseCommand(prompt) : null;
  const isSetupCmd = ["profile", "confirm", "web"].includes(cmd?.name);
  const isPrivate = Boolean(prompt && (isSetupCmd || (privateInput(prompt) && !invitationForAssistant(prompt))));
  if (!sessionEvent(input).primary) {
    if (isPrivate) {
      return { stop: "EverOS: use a persisted primary user session to connect or change settings. No credentials were sent." };
    }
    ctx.debug("PreInvocation: skipping subagent session");
    return undefined;
  }
  if (input._identityUnresolved) {
    if (cmd?.name === "off") return recall(input, ctx);
    if (isPrivate || cmd) return { stop: unresolvedMessage(input._identityErrorReason) };
    ctx.debug("PreInvocation: skipping recall because session identity could not be verified");
    return undefined;
  }
  const sessionId = input.session_id ?? "unknown";
  if (!prompt) return undefined;
  const unidentified = !input.session_id || sessionId === "unknown" || sessionId === "default";
  if (unidentified && !isPrivate && !cmd) {
    ctx.debug("PreInvocation: skipping unidentified session");
    return undefined;
  }

  const config = cmd?.name === "status" || cmd?.name === "off" || (unidentified && !isPrivate)
    ? ctx.config
    : loadConfig();
  const nextCtx = { ...ctx, config };
  const handoff = await openHandoff(input, config);
  // The destination still needs the ordinary recall path to open its
  // engine session before any session-scoped MCP calls.
  if (handoff && (handoff.stop || !parseHandoffPrompt(prompt))) return handoff;
  const isCommand = Boolean(cmd);
  if (isCommand || privateInput(prompt)) return recall(input, nextCtx);

  const detail = readStateDetail(config.dataDir, sessionId);
  if (!captureEnabled(detail)) return recall(input, nextCtx);

  const stepMarker = input.initialNumSteps ?? input.stepIdx ?? "";
  const turnSig = crypto.createHash("sha256").update(`${stepMarker}:${prompt}`).digest("hex").slice(0, 16);

  let duplicate = false;
  const saved = mutateState(config.dataDir, sessionId, (cur) => {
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
  const result = await recall({ ...input, turn_id: input.turn_id ?? turnSig }, nextCtx);
  if (!handoff) return result;
  return { ...result, additionalContext:[result?.additionalContext, handoff.additionalContext].filter(Boolean).join("\n") };
});
