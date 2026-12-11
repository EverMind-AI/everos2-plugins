#!/usr/bin/env node
import { runHook } from "./lib/hook-io.js";
import { isConnected } from "./lib/config.js";
import { reportActivity } from "./lib/activity.js";
import { createClient, deadline } from "./lib/everos.js";
import { writeTurn } from "./lib/session.js";
import { readState, updateState } from "./lib/state.js";
import { readLatestTurn } from "./lib/transcript.js";
import { ACTIVITY_DEADLINE_MS, AGENT_NAME, CAPTURE_DEADLINE_MS } from "./lib/constants.js";

/**
 * Antigravity has no SessionEnd or PreCompact hook; capture durably on Stop
 * after every completed execution loop so the engine always receives the turn
 * and extracts automatically after idle timeout.
 */
runHook("Stop", async (input, { config, debug }) => {
  const sessionId = input.session_id;
  if (sessionId && input.transcript_path) updateState(config.dataDir, sessionId, { transcriptPath: input.transcript_path });
  if (!isConnected(config) || !sessionId) return undefined;
  const state = readState(config.dataDir, sessionId);
  if (!state.upload) return undefined;

  // Prefer the host's execution/invocation counter (or turn timestamp) over the
  // recall dedupe hash so repeating the same prompt in a later turn gets a distinct message_id.
  const turnMarker =
    input.executionNum ??
    input.invocationNum ??
    state.prompts?._lastTurnTs ??
    state.prompts?._lastRecalledSig ??
    "turn";
  const turnKey = `${sessionId}:${turnMarker}`;
  const messages = await readLatestTurn(
    input.transcript_path ?? state.transcriptPath,
    {
      prompt: input.prompt || state.prompts?._lastPrompt,
      promptId: `${turnKey}:u`,
      ts: state.prompts?._lastTurnTs,
    },
    { userId: config.subject ?? "user", agentId: AGENT_NAME, turnKey },
  );
  if (!messages.length) return undefined;

  const client = createClient(config);
  const committed = await writeTurn(client, {
    hostSessionId: sessionId,
    dataDir: config.dataDir,
    cwd: input.cwd ?? process.cwd(),
    messages,
    signal: deadline(CAPTURE_DEADLINE_MS),
    debug,
  });
  if (committed > 0) {
    await reportActivity(client, {
      hostSessionId: sessionId,
      dataDir: config.dataDir,
      cwd: input.cwd ?? process.cwd(),
      prompt: messages.find((m) => m.role === "user")?.content,
      signal: deadline(ACTIVITY_DEADLINE_MS),
      debug,
    });
  }
  return undefined;
});
