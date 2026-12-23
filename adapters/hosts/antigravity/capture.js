#!/usr/bin/env node
import { loadConfig } from "#everos/configuration";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "./hook-io.js";
import { diskPrompts } from "../generic/generic-transcript.js";
import { recordLive } from "../../../core/memory/recording.js";
import { readStateDetail, updateState } from "#everos/session-store";
import { readLatestTurn, scanCompactions, turnToTaggedMessages } from "./transcript.js";
import { AGENT_NAME } from "../../../ports/constants.js";

/**
 * Antigravity has no SessionEnd or PreCompact hook; capture durably on Stop
 * after every completed execution loop so the engine always receives the turn
 * (plus any native CHECKPOINT compaction boundaries) and extracts automatically.
 */
runHook("Stop", async (input, { debug }) => {
  if (!sessionEvent(input).primary || input._identityUnresolved) {
    debug("Stop skipped (subagent or unresolved session)");
    return undefined;
  }
  const sessionId = input.session_id;
  if (!sessionId || sessionId === "unknown") return undefined;
  const config = loadConfig();
  const initial = readStateDetail(config.dataDir, sessionId);
  if (input.transcript_path && initial.ok) {
    updateState(config.dataDir, sessionId, { transcriptPath: input.transcript_path });
  }
  if (!initial.ok) return;
  const turnId = input.turn_id ?? initial.state.prompts?._lastRecalledSig;
  const transcriptPath = input.transcript_path ?? initial.state.transcriptPath;
  await recordLive({
    config, hostSessionId: sessionId, cwd: input.cwd, turnId, debug,
  }, async state => {
    const scan = transcriptPath ? await scanCompactions(transcriptPath) : null;
    const diskTurnId = scan?.turnOrder?.at(-1) ?? null;
    const promptMatches =
      !input.turn_id || input.turn_id === state.prompts?._lastRecalledSig;
    const expectedPrompt =
      input.prompt || (promptMatches ? state.prompts?._lastPrompt : "");

    // Prefer the host's execution/invocation counter (or turn timestamp) over the
    // recall dedupe hash so repeating the same prompt in a later turn gets a distinct message_id.
    const turnMarker =
      input.executionNum ??
      input.invocationNum ??
      state.prompts?._lastTurnTs ??
      state.prompts?._lastRecalledSig ??
      "turn";
    const turnKey = `${sessionId}:${turnMarker}`;

    return {
      scan, transcriptPath, authTurnId: turnId ?? diskTurnId,
      disk: {
        diskTurnId, ...diskPrompts({ scan, diskTurnId, expectedPrompt }),
        convert: selection => turnToTaggedMessages(scan, diskTurnId, {
          userId: config.subject ?? "user", agentId: AGENT_NAME,
          allowedCompactions: selection.allowedIds, emptyCompactionSummary: selection.emptySummary,
        }),
        fallback: () => readLatestTurn(
          null,
          {
            prompt: expectedPrompt || undefined,
            promptId: `${turnKey}:u`,
            ts: promptMatches ? state.prompts?._lastTurnTs : undefined,
          },
          { userId: config.subject ?? "user", agentId: AGENT_NAME, turnKey },
        ),
      },
    };
  });
});
