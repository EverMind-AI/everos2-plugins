#!/usr/bin/env node
import fs from "node:fs/promises";
import { runHook } from "./lib/hook-io.js";
import { isConnected } from "./lib/config.js";
import { reportActivity } from "./lib/activity.js";
import { createClient, deadline } from "./lib/everos.js";
import { writeTurn } from "./lib/session.js";
import { readState, updateState } from "./lib/state.js";
import { lastPromptId, parseTranscript, readTurn, toEverosMessages } from "./lib/transcript.js";
import { ACTIVITY_DEADLINE_MS, AGENT_NAME, CAPTURE_DEADLINE_MS } from "./lib/constants.js";

async function readFileOrEmpty(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

runHook("Stop", async (input, ctx) => {
  const { config, debug } = ctx;
  const sessionId = input.session_id;
  const transcriptPath = input.transcript_path;
  if (sessionId && transcriptPath) updateState(config.dataDir, sessionId, { transcriptPath });
  if (!isConnected(config)) return undefined;
  if (sessionId && !readState(config.dataDir, sessionId).upload) {
    debug("upload is off for this session; the turn is not sent");
    return undefined;
  }
  if (!sessionId || !transcriptPath) {
    debug(`missing stdin fields: session_id=${sessionId} transcript_path=${transcriptPath}`);
    return undefined;
  }
  // prompt_id is documented as optional. When it is absent, the turn that just
  // ended is the last one on disk; without this the hook would be a silent no-op.
  let promptId = input.prompt_id;
  if (!promptId) {
    promptId = lastPromptId(parseTranscript(await readFileOrEmpty(transcriptPath)));
    debug(`no prompt_id on stdin; falling back to the last turn (${promptId})`);
    if (!promptId) return undefined;
  }

  const turn = await readTurn(transcriptPath, promptId);
  const messages = toEverosMessages(turn, { userId: config.subject ?? "user", agentId: AGENT_NAME });
  if (messages.length === 0) {
    debug(`nothing to capture for ${promptId}`);
    return undefined;
  }

  // A Stop that fires twice for one prompt (interrupt, then resume) re-sends the
  // turn; every message keeps its message_id, so the engine takes the repeat
  // without storing anything twice.
  const client = createClient(config);
  const committed = await writeTurn(client, {
    hostSessionId: sessionId,
    dataDir: config.dataDir,
    cwd: input.cwd ?? process.cwd(),
    messages,
    signal: deadline(CAPTURE_DEADLINE_MS),
    debug,
  });
  // What the session works on now, for the team's live view: after the turn
  // is stored, so the session is open in its project (activity.js).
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
  debug(`stored ${committed} of ${messages.length} messages for ${promptId}`);
  return config.verbose && committed ? { systemMessage: `EverOS: saved ${committed} messages` } : undefined;
});
