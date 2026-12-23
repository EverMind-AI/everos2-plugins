import { diskPrompts } from "../generic/generic-transcript.js";
import { recordLive } from "../../../core/memory/recording.js";
import { readStateDetail, updateState } from "#everos/session-store";
import { readLatestTurn, scanCompactions, turnToTaggedMessages } from "./transcript.js";
import { AGENT_NAME } from "../../../ports/constants.js";

// SessionEnd may carry the last persisted turn without a preceding Stop.
export async function captureLatest(input, config, debug, { ending = false, diskOnly = false } = {}) {
  const sessionId = input.session_id;
  if (!sessionId || sessionId === "unknown") return undefined;
  const initial = readStateDetail(config.dataDir, sessionId);
  if (input.transcript_path && initial.ok) {
    updateState(config.dataDir, sessionId, { transcriptPath: input.transcript_path });
  }
  if (!initial.ok) return;
  const turnId = input.generation_id ?? initial.state.prompts?._lastGenerationId;
  const transcriptPath = input.transcript_path ?? initial.state.transcriptPath;
  if (diskOnly && !transcriptPath) return;
  await recordLive({
    config, hostSessionId: sessionId, cwd: input.cwd, turnId, debug, ending,
  }, async state => {
    const scan = transcriptPath ? await scanCompactions(transcriptPath) : null;
    const diskTurnId = scan?.turnOrder?.at(-1) ?? null;
    const promptMatches =
      !input.generation_id || input.generation_id === state.prompts?._lastGenerationId;
    const expectedPrompt = promptMatches ? state.prompts?._lastPrompt : "";

    const turnKey = turnId ?? "turn";
    return {
      scan, transcriptPath, authTurnId: turnId ?? diskTurnId,
      disk: {
        diskTurnId, ...diskPrompts({ scan, diskTurnId, expectedPrompt }),
        convert: selection => turnToTaggedMessages(scan, diskTurnId, {
          userId: config.subject ?? "user", agentId: AGENT_NAME,
          allowedCompactions: selection.allowedIds, emptyCompactionSummary: selection.emptySummary,
        }),
        fallback: diskOnly ? null : () => readLatestTurn(
          null,
          {
            prompt: expectedPrompt || undefined,
            promptId: `${sessionId}:${turnKey}:u`,
            response: input.response ?? input.assistant_message ?? "",
            responseId: `${sessionId}:${turnKey}:a`,
            ts: promptMatches ? state.prompts?._lastTurnTs : undefined,
          },
          { userId: config.subject ?? "user", agentId: AGENT_NAME, turnKey: `${sessionId}:${turnKey}` },
        ),
      },
    };
  });
}
