#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "./hook-io.js";
import { captureLatest } from "./latest.js";
import { stableMessageId } from "../generic/generic-turn.js";
import { finishRecording, recordLive } from "../../../core/memory/recording.js";
import { pruneState } from "#everos/session-store";

runHook("sessionEnd", async (input, { debug }) => {
  const event = input.hook_event_name ?? "sessionEnd";
  if (!sessionEvent(input).primary) {
    debug(`${event}: skipping subagent session`);
    return undefined;
  }
  const sessionId = input.session_id;
  if (!sessionId || sessionId === "unknown") return undefined;
  const config = loadConfig();
  const ending = event === "sessionEnd";
  try {
    await captureLatest(input, config, debug, { ending, diskOnly: true });
    if (event === "preCompact") {
      await recordLive({ config, hostSessionId: sessionId, cwd: input.cwd, debug }, state => {
        const seed = input.compaction_id ?? input.generation_id ?? ("precompact:" + (state.lastCommittedEntryIndex ?? -1));
        return { compaction: {
          id: stableMessageId("cmp", sessionId + ":" + seed),
          entryIndex: (state.lastCommittedEntryIndex ?? -1) + 1, ts: Date.now(),
          summary: state.hadOffGap ? "" : String(input.summary ?? ""),
        } };
      });
    }
  } catch (error) {
    debug(event + ": capture before seal failed: " + error.message);
  }
  await finishRecording({ config, hostSessionId: sessionId, ending, debug });
  if (ending) pruneState(config.dataDir);
});
