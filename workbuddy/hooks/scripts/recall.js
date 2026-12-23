import { loadConfig } from "./lib/config.js";
import { sessionEvent } from "./lib/host-input.js";
import { runHook } from "./lib/hook-io.js";
import { parseCommand } from "./lib/command-input.js";
import { invitationForAssistant, privateInput } from "./lib/private-input.js";
import { recall } from "./lib/recall.js";
import { userText } from "./lib/transcript.js";

runHook("UserPromptSubmit", (input, ctx) => {
  const prompt = userText(input.prompt ?? "");
  const cmd = prompt ? parseCommand(prompt) : null;
  const isSetupCmd = ["profile", "confirm", "web"].includes(cmd?.name);
  const isPrivate = Boolean(prompt && (isSetupCmd || (privateInput(prompt) && !invitationForAssistant(prompt))));
  const primary = sessionEvent(input).primary;
  const unidentified = !input.session_id || input.session_id === "unknown" || input.session_id === "default";
  if (unidentified && !cmd && !isPrivate) {
    ctx.debug("UserPromptSubmit: skipping unidentified session");
    return undefined;
  }
  const config = !primary || cmd?.name === "status" || cmd?.name === "off" || (unidentified && !isPrivate)
    ? ctx.config
    : loadConfig();
  return recall({ ...input, prompt }, { ...ctx, config });
});
