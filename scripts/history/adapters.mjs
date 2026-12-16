/** Static imports keep each installed history bundle independent of other plugins. */
import * as claudeTranscript from "../../claude-code/hooks/scripts/lib/transcript.js";
import * as codexTranscript from "../../codex/hooks/scripts/lib/transcript.js";
import * as agyTranscript from "../../antigravity/hooks/scripts/lib/transcript.js";
import { syncHistory as claudeSync } from "../../claude-code/hooks/scripts/lib/sync-history.js";
import { syncHistory as codexSync } from "../../codex/hooks/scripts/lib/sync-history.js";
import { syncHistory as agySync } from "../../antigravity/hooks/scripts/lib/sync-history.js";

export const adapters = {
  "claude-code": { transcript: claudeTranscript, syncHistory: claudeSync },
  codex: { transcript: codexTranscript, syncHistory: codexSync },
  antigravity: { transcript: agyTranscript, syncHistory: agySync },
};

export const pluginHosts = ["claude-code", "codex", "cursor", "antigravity", "opencode", "pi", "dsh", "hermes"];
