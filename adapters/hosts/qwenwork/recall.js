import { runHook } from "../../../ports/hook-io.js";
import { recall } from "../../../core/memory/recall.js";
import { promptText } from "./transcript.js";

runHook("UserPromptSubmit", (input, ctx) => {
  const prompt = promptText(input.prompt);
  if (!input.session_id || !prompt) return;
  return recall({ ...input, prompt }, ctx);
});
