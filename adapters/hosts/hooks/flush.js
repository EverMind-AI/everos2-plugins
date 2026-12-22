#!/usr/bin/env node
import { captureEnabled } from "../../../core/memory/session-policy.js";
import { runHook } from "./hook-io.js";
import { isConnected } from "#everos/configuration";
import { endActivity } from "../../../core/project/activity.js";
import { createClient, deadline } from "#everos/memory-client";
import { seal } from "../../../core/memory/session.js";
import { ensureConnectionScope, pruneState, readStateDetail } from "#everos/session-store";
import { FLUSH_DISPATCH_MS } from "../../../ports/constants.js";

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
  const detail = readStateDetail(config.dataDir, input.session_id);
  if (isConnected(config) && captureEnabled(detail)) {
    if (!ensureConnectionScope(config.dataDir, input.session_id, config).ok) return undefined;
    const client = createClient(config);
    // the session's live activity ends with it, rather than thirty minutes on
    if (event === "SessionEnd" && config.memory !== "agent_memory") {
      await endActivity(client, { hostSessionId: input.session_id, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug });
    }
    try {
      await seal(client, {
        hostSessionId: input.session_id,
        dataDir: config.dataDir,
        signal: deadline(FLUSH_DISPATCH_MS),
        debug,
      });
    } catch (error) {
      debug(`${event}: seal failed: ${error.message}`);
    }
  }
  // The session is over, so this is the one moment nobody is waiting on us.
  if (event === "SessionEnd") {
    const removed = pruneState(config.dataDir);
    if (removed) debug(`pruned ${removed} stale state files`);
  }
  return undefined;
});
