import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "../../../ports/hook-io.js";
import { recall } from "../../../core/memory/recall.js";
import { parseCommand } from "../../../core/tools/commands.js";
import { invitationForAssistant, privateInput } from "../../../core/onboarding/private-input.js";
import { openHandoff } from "./new-chat.js";
import { inspectFlashSession, promptText } from "./transcript.js";

function unresolvedMessage(errorReason) {
  return errorReason === "sqlite_unavailable"
    ? "EverOS: could not verify session identity because SQLite is unavailable on Node < 22 (install sqlite3/python3 or upgrade to Node 22+)."
    : "EverOS: could not verify session identity from the host database; memory commands are paused.";
}

runHook("UserPromptSubmit", async (input, ctx) => {
  const prompt = promptText(input.prompt);
  const cmd = prompt ? parseCommand(prompt) : null;
  const isSetupCmd = ["profile", "confirm", "web"].includes(cmd?.name);
  const isPrivate = Boolean(prompt && (isSetupCmd || (privateInput(prompt) && !invitationForAssistant(prompt))));
  const ev = sessionEvent(input);
  const info = inspectFlashSession(input.session_id, input.prompt_id, input.transcript_path, ev.parentSessionId);
  if (!ev.primary || info.isSubagent) {
    if (isPrivate) {
      return { stop: "EverOS: use a persisted primary user session to connect or change settings. No credentials were sent." };
    }
    ctx.debug("UserPromptSubmit: skipping subagent session");
    return undefined;
  }
  if (info.unresolved) {
    if (cmd?.name === "off") return recall({ ...input, prompt }, ctx);
    if (isPrivate || cmd) return { stop: unresolvedMessage(info.errorReason) };
    ctx.debug("UserPromptSubmit: skipping recall because session identity could not be verified");
    return undefined;
  }
  if (!prompt) return;
  const unidentified = !input.session_id || input.session_id === "unknown" || input.session_id === "default";
  if (unidentified && !isPrivate && !cmd) return;
  const config = cmd?.name === "status" || cmd?.name === "off" || (unidentified && !isPrivate)
    ? ctx.config
    : loadConfig();
  const handoff = await openHandoff({ ...input, prompt }, config);
  return handoff ?? recall({ ...input, prompt }, { ...ctx, config });
});
