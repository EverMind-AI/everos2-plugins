import fs from "node:fs/promises";
import { runHook } from "../../../ports/hook-io.js";
import { sessionEvent } from "../common/host-input.js";
import { captureTurn } from "../../../core/memory/capture-turn.js";

async function readFileOrEmpty(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

// Some hosts omit the last turn ID on Stop. Resolve it only when the core
// permits reading this transcript. The fallback never grants permission.
export function onStop({ idField, lastId, transcript, prompt }) {
  runHook("Stop", async (input, ctx) => {
    const written = await captureTurn(sessionEvent(input), ctx, {
      resolveWorkspace: ctx.resolveWorkspace,
      async resolveTurn(file) {
        if (input[idField]) return input[idField];
        const turnId = lastId(transcript.parseTranscript(await readFileOrEmpty(file)));
        ctx.debug("no " + idField + " on stdin; falling back to the last turn (" + turnId + ")");
        return turnId;
      },
      readTurn: transcript.readTurn,
      scanCompactions: transcript.scanCompactions,
      turnToTaggedMessages: transcript.turnToTaggedMessages,
      prompt,
    });
    return ctx.config.verbose && written ? { systemMessage: "EverOS: saved " + written + " messages" } : undefined;
  });
}
