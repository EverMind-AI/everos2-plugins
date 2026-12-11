#!/usr/bin/env node
import fs from "node:fs/promises";
import { runHook } from "./lib/hook-io.js";
import { isConnected } from "./lib/config.js";
import { reportActivity } from "./lib/activity.js";
import { createClient, deadline } from "./lib/everos.js";
import { writeTurn } from "./lib/session.js";
import { readState, updateState } from "./lib/state.js";
import { lastTurnId, parseTranscript, readTurn, toEverosMessages } from "./lib/transcript.js";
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
  // Codex stamps turn_id on the Stop payload AND on every transcript item, so
  // the turn is addressable directly. Falling back to the last turn on disk
  // keeps the hook working if a future version stops sending it.
  let turnId = input.turn_id;
  if (!turnId) {
    turnId = lastTurnId(parseTranscript(await readFileOrEmpty(transcriptPath)));
    debug(`no turn_id on stdin; falling back to the last turn (${turnId})`);
    if (!turnId) return undefined;
  }

  const turn = await readTurn(transcriptPath, turnId);
  // What the user actually typed, as the host reported it at UserPromptSubmit.
  // Without it every `<recommended_plugins>` block and every AGENTS.md dump
  // Codex posts as role:"user" would be stored as the user's own words.
  const userPrompt = readState(config.dataDir, sessionId).prompts[turnId];
  if (!userPrompt) debug(`no recorded prompt for ${turnId}; falling back to shape matching`);
  const messages = toEverosMessages(turn, { userId: config.subject ?? "user", agentId: AGENT_NAME, userPrompt });
  if (messages.length === 0) {
    debug(`nothing to capture for ${turnId}`);
    return undefined;
  }

  // A Stop that fires twice for one turn re-sends it; every message keeps its
  // message_id (the rollout item's id), so the engine takes the repeat without
  // storing anything twice.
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
      prompt: userPrompt ?? messages.find((m) => m.role === "user")?.content,
      signal: deadline(ACTIVITY_DEADLINE_MS),
      debug,
    });
  }
  debug(`stored ${committed} of ${messages.length} messages for ${turnId}`);
  return config.verbose && committed ? { systemMessage: `EverOS: saved ${committed} messages` } : undefined;
});
