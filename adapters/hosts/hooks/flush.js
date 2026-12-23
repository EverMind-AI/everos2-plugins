#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "./hook-io.js";
import * as transcript from "../../../ports/transcript.js";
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
  const { debug } = ctx;
  const event = input.hook_event_name ?? "SessionEnd";
  const ev = sessionEvent(input);
  if (!ev.primary) {
    debug(`${event}: skipping subagent session`);
    return undefined;
  }
  if (typeof transcript.inspectSubagentTranscript === "function") {
    const info = await transcript.inspectSubagentTranscript(input.transcript_path, input, ev.parentSessionId);
    if (info?.isSubagent || info?.unresolved) {
      debug(`${event}: skipping subagent or unresolved session`);
      return undefined;
    }
  } else if (await transcript.isSubagentTranscript?.(input.transcript_path, input)) {
    debug(`${event}: skipping subagent session`);
    return undefined;
  }
  if (!input.session_id || input.session_id === "unknown") {
    debug(`${event}: no session_id`);
    return undefined;
  }
  const config = loadConfig();
  await finishRecording({ config, hostSessionId: input.session_id, ending: event === "SessionEnd", debug });
  // The session is over, so this is the one moment nobody is waiting on us.
  if (event === "SessionEnd") {
    const removed = pruneState(config.dataDir);
    if (removed) debug(`pruned ${removed} stale state files`);
  }
  return undefined;
});
