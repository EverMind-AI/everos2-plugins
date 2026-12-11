#!/usr/bin/env node
import { runHook } from "./lib/hook-io.js";
import { isConnected } from "./lib/config.js";
import { endActivity, reportActivity } from "./lib/activity.js";
import { createClient, deadline } from "./lib/everos.js";
import { seal, writeTurn } from "./lib/session.js";
import { pruneState, readState, updateState } from "./lib/state.js";
import { readLatestTurn } from "./lib/transcript.js";
import { ACTIVITY_DEADLINE_MS, AGENT_NAME, CAPTURE_DEADLINE_MS, FLUSH_DISPATCH_MS } from "./lib/constants.js";

runHook("sessionEnd", async (input, { config, debug }) => {
  const event = input.hook_event_name ?? "sessionEnd";
  const sessionId = input.session_id;
  if (!sessionId) return undefined;
  if (input.transcript_path) updateState(config.dataDir, sessionId, { transcriptPath: input.transcript_path });

  const state = readState(config.dataDir, sessionId);
  if (isConnected(config) && state.upload) {
    const client = createClient(config);
    // In headless `cursor agent -p`, `sessionEnd` fires with `transcript_path` without `stop`.
    // Capture the latest turn idempotently before sealing so nothing is lost.
    const transcriptPath = input.transcript_path ?? state.transcriptPath;
    if (transcriptPath) {
      try {
        const turnKey = input.generation_id ?? state.prompts?._lastGenerationId ?? "end";
        const messages = await readLatestTurn(
          transcriptPath,
          null,
          { userId: config.subject ?? "user", agentId: AGENT_NAME, turnKey: `${sessionId}:${turnKey}` },
        );
        if (messages.length) {
          const committed = await writeTurn(client, {
            hostSessionId: sessionId,
            dataDir: config.dataDir,
            cwd: input.cwd ?? process.cwd(),
            messages,
            signal: deadline(CAPTURE_DEADLINE_MS),
            debug,
          });
          if (committed > 0 && event !== "sessionEnd") {
            await reportActivity(client, {
              hostSessionId: sessionId,
              dataDir: config.dataDir,
              cwd: input.cwd ?? process.cwd(),
              prompt: messages.find((m) => m.role === "user")?.content,
              signal: deadline(ACTIVITY_DEADLINE_MS),
              debug,
            });
          }
        }
      } catch (error) {
        debug(`${event}: capture before seal failed: ${error.message}`);
      }
    }
    if (event === "sessionEnd") {
      await endActivity(client, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug });
    }
    try {
      await seal(client, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug });
    } catch (error) {
      debug(`${event}: seal failed: ${error.message}`);
    }
  }
  if (event === "sessionEnd") pruneState(config.dataDir);
  return undefined;
});
