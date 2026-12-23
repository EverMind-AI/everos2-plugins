import fs from "node:fs/promises";
import { loadConfig } from "#everos/configuration";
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
    const ev = sessionEvent(input);
    if (!ev.primary || !ev.id || ev.id === "unknown") {
      ctx.debug("Stop: skipping subagent or unidentified session");
      return undefined;
    }
    const checkSubagent = async (file) => {
      if (typeof transcript.inspectSubagentTranscript === "function") {
        const info = await transcript.inspectSubagentTranscript(file, input, ev.parentSessionId);
        return Boolean(info?.isSubagent || info?.unresolved);
      }
      return Boolean(await transcript.isSubagentTranscript?.(file, input));
    };
    if (await checkSubagent(input.transcript_path)) {
      ctx.debug("Stop: skipping subagent or unresolved session");
      return undefined;
    }
    const config = loadConfig();
    const written = await captureTurn(ev, { ...ctx, config }, {
      resolveWorkspace: ctx.resolveWorkspace,
      async resolveTurn(file) {
        if (input[idField]) return input[idField];
        const turnId = lastId(transcript.parseTranscript(await readFileOrEmpty(file)));
        ctx.debug("no " + idField + " on stdin; falling back to the last turn (" + turnId + ")");
        return turnId;
      },
      isSubagent: async () => false,
      readTurn: transcript.readTurn,
      scanCompactions: transcript.scanCompactions,
      turnToTaggedMessages: transcript.turnToTaggedMessages,
      prompt,
    });
    return config.verbose && written ? { systemMessage: "EverOS: saved " + written + " messages" } : undefined;
  });
}
