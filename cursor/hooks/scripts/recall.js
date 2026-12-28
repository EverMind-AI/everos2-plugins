#!/usr/bin/env node
import { loadConfig } from "./lib/config.js";
import { captureEnabled } from "./lib/session-policy.js";
import { sessionEvent } from "./lib/host-input.js";
import { runHook } from "./lib/hook-io.js";
import { routeHandoff } from "./lib/new-chat.js";
import { parseCommand } from "./lib/commands.js";
import { invitationForAssistant, privateInput } from "./lib/private-input.js";
import { recall } from "./lib/recall.js";
import { readStateDetail, updateState } from "./lib/state.js";

runHook("beforeSubmitPrompt", async (input, ctx) => {
  const prompt = (input.prompt ?? "").trim();
  const handoff = await routeHandoff(input, ctx.config);
  if (handoff) return handoff;
  const cmd = prompt ? parseCommand(prompt) : null;
  const isSetupCmd = ["profile", "confirm", "web"].includes(cmd?.name);
  const isPrivate = Boolean(prompt && (isSetupCmd || (privateInput(prompt) && !invitationForAssistant(prompt))));
  if (!sessionEvent(input).primary) {
    if (isPrivate) {
      return { stop: "EverOS: use a persisted primary user session to connect or change settings. No credentials were sent." };
    }
    ctx.debug("beforeSubmitPrompt: skipping subagent session");
    return undefined;
  }
  const unidentified = !input.session_id || input.session_id === "unknown" || input.session_id === "default";
  if (unidentified && !isPrivate && !cmd) {
    ctx.debug("beforeSubmitPrompt: skipping unidentified session");
    return undefined;
  }
  const config = cmd?.name === "status" || cmd?.name === "off" || (unidentified && !isPrivate)
    ? ctx.config
    : loadConfig();
  const turnId = input.generation_id ?? `cursor_${Date.now()}`;
  if (prompt && input.session_id && !parseCommand(prompt) && !privateInput(prompt)) {
    const detail = readStateDetail(config.dataDir, input.session_id);
    if (captureEnabled(detail)) {
      updateState(config.dataDir, input.session_id, {
        prompts: {
          ...detail.state.prompts,
          _lastPrompt: prompt,
          _lastGenerationId: turnId,
          _lastTurnTs: Date.now(),
        },
      });
    }
  }
  return recall({ ...input, prompt_id: input.prompt_id ?? turnId }, { ...ctx, config });
});
