#!/usr/bin/env node
import { captureEnabled } from "../../../core/memory/session-policy.js";
import { runHook } from "./hook-io.js";
import { isConnected } from "#everos/configuration";
import { reportActivity } from "../../../core/project/activity.js";
import { createClient, deadline } from "#everos/memory-client";
import {
  isDiskTurnAuthorized,
  prepareCaptureGuard,
  selectTurnCompactions,
} from "../generic/generic-transcript.js";
import { writeCapturedTurn } from "../../../core/memory/generic-capture.js";
import { readStateDetail, updateState } from "#everos/session-store";
import { readLatestTurn, scanCompactions, turnToTaggedMessages } from "./transcript.js";
import { ACTIVITY_DEADLINE_MS, AGENT_NAME, CAPTURE_DEADLINE_MS } from "../../../ports/constants.js";

/**
 * Antigravity has no SessionEnd or PreCompact hook; capture durably on Stop
 * after every completed execution loop so the engine always receives the turn
 * (plus any native CHECKPOINT compaction boundaries) and extracts automatically.
 */
runHook("Stop", async (input, { config, debug }) => {
  const sessionId = input.session_id;
  if (!sessionId) return undefined;
  const initial = readStateDetail(config.dataDir, sessionId);
  if (input.transcript_path && initial.ok) {
    updateState(config.dataDir, sessionId, { transcriptPath: input.transcript_path });
  }
  if (!isConnected(config) || !captureEnabled(initial)) return undefined;

  const transcriptPath = input.transcript_path ?? initial.state.transcriptPath;
  const scan = transcriptPath ? await scanCompactions(transcriptPath) : null;
  const diskTurnId = scan?.turnOrder?.at(-1) ?? null;
  const authTurnId = input.turn_id ?? initial.state.prompts?._lastRecalledSig ?? diskTurnId;

  const guard = prepareCaptureGuard(config.dataDir, sessionId, config, {
    turnId: authTurnId,
    scan,
    transcriptPath,
  });
  if (!guard.ok) {
    debug(`Stop skipped (${guard.reason})`);
    return undefined;
  }

  const promptMatches =
    !input.turn_id || input.turn_id === initial.state.prompts?._lastRecalledSig;
  const expectedPrompt =
    input.prompt || (promptMatches ? initial.state.prompts?._lastPrompt : "");

  let tagged = [];
  let usedDiskTurn = false;
  let capturedTurnId = diskTurnId;
  if (scan && diskTurnId) {
    const diskGuard = isDiskTurnAuthorized(config.dataDir, sessionId, config, {
      guard,
      scan,
      transcriptPath,
      diskTurnId,
      authTurnId,
      expectedPrompt,
    });
    if (diskGuard.ok) {
      usedDiskTurn = true;
      const sel = selectTurnCompactions(scan, diskTurnId, guard.state, transcriptPath);
      tagged = turnToTaggedMessages(scan, diskTurnId, {
        userId: config.subject ?? "user",
        agentId: AGENT_NAME,
        allowedCompactions: sel.allowedIds,
        emptyCompactionSummary: sel.emptySummary,
      });
    } else {
      capturedTurnId = null;
      debug(`Stop skipped unauthorized disk turn ${diskTurnId} (${diskGuard.reason})`);
    }
  }

  // Prefer the host's execution/invocation counter (or turn timestamp) over the
  // recall dedupe hash so repeating the same prompt in a later turn gets a distinct message_id.
  const turnMarker =
    input.executionNum ??
    input.invocationNum ??
    initial.state.prompts?._lastTurnTs ??
    initial.state.prompts?._lastRecalledSig ??
    "turn";
  const turnKey = `${sessionId}:${turnMarker}`;

  let messages = tagged.map((t) => t.message);
  if (!messages.length && !usedDiskTurn) {
    messages = await readLatestTurn(
      null,
      {
        prompt: expectedPrompt || undefined,
        promptId: `${turnKey}:u`,
        ts: promptMatches ? initial.state.prompts?._lastTurnTs : undefined,
      },
      { userId: config.subject ?? "user", agentId: AGENT_NAME, turnKey },
    );
  }
  if (!messages.length) return undefined;

  const client = createClient(config);
  const committed = await writeCapturedTurn(client, {
    guard, scan: usedDiskTurn ? scan : null, transcriptPath, turnId: capturedTurnId, tagged,
    hostSessionId: sessionId,
    dataDir: config.dataDir,
    cwd: input.cwd ?? process.cwd(),
    memory: config.memory,
    messages,
    signal: deadline(CAPTURE_DEADLINE_MS),
    debug,
    config,
  });
  if (committed > 0 && config.memory !== "agent_memory") {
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
