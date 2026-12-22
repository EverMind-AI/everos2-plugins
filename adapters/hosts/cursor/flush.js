#!/usr/bin/env node
import { captureEnabled } from "../../../core/memory/session-policy.js";
import { runHook } from "./hook-io.js";
import { isConnected } from "#everos/configuration";
import { endActivity, reportActivity } from "../../../core/project/activity.js";
import { createClient, deadline } from "#everos/memory-client";
import {
  isDiskTurnAuthorized,
  observeHostCompaction,
  prepareCaptureGuard,
  selectTurnCompactions,
} from "../generic/generic-transcript.js";
import { stableMessageId } from "../generic/generic-turn.js";
import { writeCapturedTurn } from "../../../core/memory/generic-capture.js";
import { seal } from "../../../core/memory/session.js";
import { connectionKey, pruneState, readStateDetail, updateState } from "#everos/session-store";
import { scanCompactions, turnToTaggedMessages } from "./transcript.js";
import { ACTIVITY_DEADLINE_MS, AGENT_NAME, CAPTURE_DEADLINE_MS, FLUSH_DISPATCH_MS } from "../../../ports/constants.js";

runHook("sessionEnd", async (input, { config, debug }) => {
  const event = input.hook_event_name ?? "sessionEnd";
  const sessionId = input.session_id;
  if (!sessionId) return undefined;
  const detail = readStateDetail(config.dataDir, sessionId);
  if (input.transcript_path && detail.ok) {
    updateState(config.dataDir, sessionId, { transcriptPath: input.transcript_path });
  }
  if (!detail.ok) return undefined;

  const state = detail.state;
  const connKey = connectionKey(config);
  if (isConnected(config) && captureEnabled(detail)) {
    const client = createClient(config);
    const transcriptPath = input.transcript_path ?? state.transcriptPath;
    if (transcriptPath) {
      try {
        const scan = await scanCompactions(transcriptPath);
        const diskTurnId = scan?.turnOrder?.at(-1) ?? null;
        const authTurnId = input.generation_id ?? state.prompts?._lastGenerationId ?? diskTurnId;
        const guard = prepareCaptureGuard(config.dataDir, sessionId, config, {
          turnId: authTurnId,
          scan,
          transcriptPath,
        });
        if (guard.ok) {
          const promptMatches =
            !input.generation_id || input.generation_id === state.prompts?._lastGenerationId;
          const expectedPrompt = promptMatches ? state.prompts?._lastPrompt : "";
          let tagged = [];
          let usedDiskTurn = false;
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
              debug(`${event}: skipped unauthorized disk turn ${diskTurnId} (${diskGuard.reason})`);
            }
          }
          const messages = usedDiskTurn ? tagged.map((t) => t.message) : [];
          if (messages.length) {
            const committed = await writeCapturedTurn(client, {
              guard, scan, transcriptPath, turnId: diskTurnId, tagged,
              hostSessionId: sessionId,
              dataDir: config.dataDir,
              cwd: input.cwd ?? process.cwd(),
              memory: config.memory,
              messages,
              signal: deadline(CAPTURE_DEADLINE_MS),
              debug,
            });
            if (committed > 0 && event !== "sessionEnd" && config.memory !== "agent_memory") {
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
        }
      } catch (error) {
        debug(`${event}: capture before seal failed: ${error.message}`);
      }
    }
    if (event === "preCompact") {
      // Idempotently reset local AgentMemory ledger on Cursor preCompact (keyed
      // by compaction_id / generation_id / lastCommittedEntryIndex so replays
      // never double-count).
      const cmpSeed = input.compaction_id ?? input.generation_id ?? `precompact:${state.lastCommittedEntryIndex ?? -1}`;
      const cmp = {
        id: stableMessageId("cmp", `${sessionId}:${cmpSeed}`),
        entryIndex: (state.lastCommittedEntryIndex ?? -1) + 1,
        ts: Date.now(),
        summary: state.hadOffGap ? "" : String(input.summary ?? ""),
      };
      observeHostCompaction(config.dataDir, sessionId, cmp, { fileId: state.committedFileId ?? null, connKey });
    }
    if (event === "sessionEnd" && config.memory !== "agent_memory") {
      await endActivity(client, { hostSessionId: sessionId, dataDir: config.dataDir, signal: deadline(FLUSH_DISPATCH_MS), debug });
    }
    try {
      await seal(client, { hostSessionId: sessionId, dataDir: config.dataDir, memory: config.memory, signal: deadline(FLUSH_DISPATCH_MS), debug });
    } catch (error) {
      debug(`${event}: seal failed: ${error.message}`);
    }
  }
  if (event === "sessionEnd") pruneState(config.dataDir);
  return undefined;
});
