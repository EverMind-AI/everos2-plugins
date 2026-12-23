// QwenWork Desktop 2.8 writes Qoder JSONL: only the user record has a
// promptId. Preserve disk positions and ids for privacy floors and retries.
import * as core from "../hooks/prompt-transcript.js";
import { findFlashParent, inspectFlashSession, isFlashSubagent, normalizeHook } from "./flash.mjs";
export { findFlashParent, inspectFlashSession, isFlashSubagent, promptText } from "./flash.mjs";
export { lastPromptId, parseTranscript, readTurn, transcriptFloor, scanToTaggedMessages, turnToTaggedMessages } from "../hooks/prompt-transcript.js";

export function inspectSubagentTranscript(file, input, directParentId = null) {
  return inspectFlashSession(input?.session_id, input?.prompt_id, file, directParentId);
}

export function isSubagentTranscript(file, input) {
  return isFlashSubagent(input?.session_id, input?.prompt_id, file);
}

export function subagentParentSession(file, input) {
  const info = inspectFlashSession(input?.session_id, input?.prompt_id, file);
  return info.parentSessions ?? info.parentSessionId;
}

export async function scanCompactions(file) {
  return normalizeHook(await core.scanCompactions(file), file);
}

export async function scanCompactionsIncremental(file, cursor) {
  const result = await core.scanCompactionsIncremental(file, cursor);
  normalizeHook(result.scan, file);
  return result;
}

export async function readConversationBefore(file, options = {}) {
  const scan = options.scan ?? await scanCompactions(file);
  return core.readConversationBefore(file, { ...options, scan });
}
