import { runHook } from "./lib/hook-io.js";
import { recall } from "./lib/recall.js";
import { userText } from "./lib/transcript.js";

runHook("UserPromptSubmit", (input, ctx) => recall({ ...input, prompt: userText(input.prompt ?? "") }, ctx));
