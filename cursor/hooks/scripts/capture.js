#!/usr/bin/env node
import { runHook } from "./lib/hook-io.js";
import { isConnected } from "./lib/config.js";
import { reportActivity } from "./lib/activity.js";
import { createClient, deadline } from "./lib/everos.js";
import { writeTurn } from "./lib/session.js";
import { readState, updateState } from "./lib/state.js";
import { readLatestTurn } from "./lib/transcript.js";
import { ACTIVITY_DEADLINE_MS, AGENT_NAME, CAPTURE_DEADLINE_MS } from "./lib/constants.js";

runHook("stop", async (input, { config, debug }) => {
  const sessionId = input.session_id;
  if (sessionId && input.transcript_path) updateState(config.dataDir, sessionId, { transcriptPath: input.transcript_path });
  if (!isConnected(config) || !sessionId) return undefined;
  const state = readState(config.dataDir, sessionId);
  if (!state.upload) return undefined;

  const turnKey = input.generation_id ?? state.prompts?._lastGenerationId ?? "turn";
  const messages = await readLatestTurn(
    input.transcript_path ?? state.transcriptPath,
    {
      prompt: state.prompts?._lastPrompt,
      promptId: `${sessionId}:${turnKey}:u`,
      response: input.response ?? input.assistant_message ?? "",
      responseId: `${sessionId}:${turnKey}:a`,
      ts: state.prompts?._lastTurnTs,
    },
    { userId: config.subject ?? "user", agentId: AGENT_NAME, turnKey: `${sessionId}:${turnKey}` },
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
