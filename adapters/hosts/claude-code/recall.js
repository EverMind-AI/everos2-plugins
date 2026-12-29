#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "../hooks/hook-io.js";
import * as transcript from "../../../ports/transcript.js";
import { parseCommand } from "../../../core/tools/commands.js";
import { invitationForAssistant, privateInput } from "../../../core/onboarding/private-input.js";
import { recall } from "../../../core/memory/recall.js";
import { openHandoff } from "./new-chat.js";

runHook("UserPromptSubmit", async (input, ctx) => {
  const prompt = String(input.prompt ?? "").trim();
  const cmd = prompt ? parseCommand(prompt) : null;
  const isSetupCmd = ["profile", "confirm", "web"].includes(cmd?.name);
  const isPrivate = Boolean(prompt && (isSetupCmd || (privateInput(prompt) && !invitationForAssistant(prompt))));
  if (!sessionEvent(input).primary || await transcript.isSubagentTranscript?.(input.transcript_path, input)) {
    if (isPrivate) {
      return { stop: "EverOS: use a persisted primary user session to connect or change settings. No credentials were sent." };
    }
    ctx.debug("UserPromptSubmit: skipping subagent session");
    return undefined;
  }
  const unidentified = !input.session_id || input.session_id === "unknown" || input.session_id === "default";
  const handoff = await openHandoff(input, ctx.config);
  if (handoff) return handoff;
  if (unidentified && !isPrivate && !cmd) {
    ctx.debug("UserPromptSubmit: skipping unidentified session");
    return undefined;
  }
  const config = cmd?.name === "status" || cmd?.name === "off" || (unidentified && !isPrivate)
    ? ctx.config
    : loadConfig();
  return recall(input, { ...ctx, config });
});
