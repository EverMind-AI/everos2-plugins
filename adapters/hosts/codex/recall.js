#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "../hooks/hook-io.js";
import { openHandoff } from "./handoff-window.js";
import { recall } from "../../../core/memory/recall.js";
import { rememberPrompt } from "#everos/session-store";
import { parseCommand, setupRequest } from "../../../core/tools/command-input.js";
import { invitationForAssistant, privateInput } from "../../../core/onboarding/private-input.js";
import { inspectSubagentTranscript, isEphemeralHookInput } from "./transcript.js";

runHook("UserPromptSubmit", async (input, ctx) => {
  const prompt = String(input.prompt ?? "").trim();
  const cmd = prompt ? parseCommand(prompt) : null;
  const isSetupCmd = ["profile", "confirm", "web"].includes(cmd?.name);
  const isPrivate = Boolean(prompt && (isSetupCmd || (privateInput(prompt) && !invitationForAssistant(prompt))));
  const ev = sessionEvent(input);
  const info = ev.primary && !isEphemeralHookInput(input)
    ? await inspectSubagentTranscript(input.transcript_path, input, ev.parentSessionId)
    : null;
  if (!ev.primary || isEphemeralHookInput(input) || info?.isSubagent) {
    if (isPrivate) {
      return { stop: "EverOS: use a persisted primary user session to connect or change settings. No credentials were sent." };
    }
    ctx.debug("UserPromptSubmit: skipping subagent or ephemeral Codex session");
    return undefined;
  }
  if (info?.unresolved) {
    if (cmd?.name === "off") return recall(input, ctx);
    if (isPrivate || cmd) {
      return { stop: "EverOS: could not verify Codex session transcript; memory commands are paused." };
    }
    ctx.debug("UserPromptSubmit: skipping recall because Codex transcript could not be verified");
    return undefined;
  }
  const unidentified = !input.session_id || input.session_id === "unknown" || input.session_id === "default";
  if (unidentified && !isPrivate && !cmd) {
    ctx.debug("UserPromptSubmit: skipping unidentified session");
    return undefined;
  }
  const config = cmd?.name === "status" || cmd?.name === "off" || (unidentified && !isPrivate)
    ? ctx.config
    : loadConfig();
  const origin = process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE ?? "";
  const surface = /desktop/i.test(origin) ? "desktop" :
    /^codex[-_ ](?:tui|cli|cli_rs)$/i.test(origin) ? "cli" : info?.surface;
  const launch = await openHandoff(input, config, ctx.debug, surface);
  if (launch) {
    if (launch.additionalContext) rememberPrompt(config.dataDir, input.session_id, input.turn_id, prompt);
    return launch;
  }
  const nextCtx = { ...ctx, config, separateProjectContext: true };
  // Destination commands must be able to refuse without any state mutation.
  // Transcript conversion also recognizes commands when backfilling history.
  if (cmd || privateInput(input.prompt) || setupRequest(input.prompt)) return recall(input, nextCtx);
  // Before anything that can fail or return early: the host is telling us what
  // the user typed, and capture has no other way to know. Codex stamps its own
  // scaffolding with the same turn_id and the same role, so without this the
  // Stop hook cannot tell the user's words from the host's.
  rememberPrompt(config.dataDir, input.session_id ?? "unknown", input.turn_id, input.prompt ?? "");
  return recall(input, nextCtx);
});
