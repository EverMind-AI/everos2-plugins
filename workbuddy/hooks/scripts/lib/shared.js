// Source imports for the offline worker. The desktop installer resolves
// these to the corresponding local files in its standalone runtime.
// Cursor has the same literal commands, Claude Code enables setup filtering.
export { parseCommand } from "../../../../cursor/hooks/scripts/lib/command-input.js";
export { setupRequest } from "../../../../claude-code/hooks/scripts/lib/command-input.js";
export { hasMemoryCleanupCall, includesCredential, isSetupMessage } from "../../../../claude-code/hooks/scripts/lib/credentials.js";
export { TOOL_RESULT_MAX_CHARS, TRANSCRIPT_READ_ATTEMPTS, TRANSCRIPT_READ_DELAY_MS } from "../../../../claude-code/hooks/scripts/lib/constants.js";
export { extractText, stripInjectedEverosContext, truncateMiddle, parseTimestampMs } from "../../../../cursor/hooks/scripts/lib/generic-turn.js";
export {
  buildScanFromRaw, diskTranscriptFloor, fileIdentity, readConversationBeforeFromScan,
  scanToTaggedMessages, turnToTaggedMessages,
} from "../../../../cursor/hooks/scripts/lib/generic-transcript.js";
