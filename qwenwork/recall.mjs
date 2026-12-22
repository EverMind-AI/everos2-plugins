import { runHook } from "./lib/hook-io.js";
import { recall } from "./lib/recall.js";
import { promptText } from "./lib/transcript.js";

runHook("UserPromptSubmit", (input, ctx) => {
  const prompt = promptText(input.prompt);
  if (!input.session_id || !prompt) return;
  return recall({ ...input, prompt }, ctx);
});
