import { runHook } from "../../../ports/hook-io.js";
import { recall } from "../../../core/memory/recall.js";
import { userText } from "./transcript.js";

runHook("UserPromptSubmit", (input, ctx) => recall({ ...input, prompt: userText(input.prompt ?? "") }, ctx));
