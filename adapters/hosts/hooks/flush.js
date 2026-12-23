#!/usr/bin/env node
import { runHook } from "./hook-io.js";
import { finishRecording } from "../../../core/memory/recording.js";
import { pruneState } from "#everos/session-store";

// Registered for both SessionEnd and PreCompact: end the session, so its
// extraction runs now rather than after the engine's idle timeout. The host
// session goes on after a compaction (and after a resume); its next turn reopens
// the same engine session, and the next seal extracts what came after. A seal
// that never arrives costs nothing but time: the engine extracts a session that
// has gone quiet on its own. With upload off nothing is sent: switching it off
// ended the session already (commands.js).
runHook("SessionEnd", async (input, ctx) => {
  const { config, debug } = ctx;
  const event = input.hook_event_name ?? "SessionEnd";
  if (!input.session_id) {
    debug(`${event}: no session_id`);
    return undefined;
  }
  await finishRecording({ config, hostSessionId: input.session_id, ending: event === "SessionEnd", debug });
  // The session is over, so this is the one moment nobody is waiting on us.
  if (event === "SessionEnd") {
    const removed = pruneState(config.dataDir);
    if (removed) debug(`pruned ${removed} stale state files`);
  }
  return undefined;
});
