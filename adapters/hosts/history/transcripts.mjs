/** Static imports keep each installed history bundle independent of other plugins. */
import * as claudeTranscript from "../hooks/prompt-transcript.js";
import * as codexTranscript from "../codex/transcript.js";
import * as agyTranscript from "../antigravity/transcript.js";
import * as piTranscript from "../pi/transcript.js";
import * as opencodeTranscript from "../opencode/transcript.js";
import * as dshTranscript from "../dsh/transcript.js";
import { scanToTaggedMessages } from "../generic/generic-transcript.js";
import * as cursorTranscript from "../cursor/transcript.js";

import { hosts, historyReaderFor, historyHosts } from "../../../build/plugin-registry.mjs";
import { syncHistory } from "../../../core/history/sync-history.js";
import { lockPersonal, seal } from "../../../core/memory/session.js";

import {
  hermesTranscript,
  lockPersonal as hermesLock,
  seal as hermesSeal,
  syncHistory as hermesSync,
} from "./hermes-sync.mjs";

// The source of the history determines its format and author. It need not
// be the assistant that initiated the import. Never accept either as an MCP
// argument or infer it from the active credential.
function historySource(sourceHost, transcript, currentSession) {
  const host = hosts[sourceHost];
  return {
    transcript, lockPersonal, seal, currentSession,
    syncHistory(client, id, input, options, ...rest) {
      return syncHistory(client, id, input, {
        ...options, sourceHost, transcript, commandPrefix: host.prefix, sessionControls: !!host.controls,
      }, ...rest);
    },
  };
}

// Transcript format and the active session are separate capabilities. Reusing
// a format must not read the original assistant's current-session identifier.
const formats = {
  doubaowork: { scanToTaggedMessages }, workbuddy: { scanToTaggedMessages }, qwenwork: claudeTranscript,
  "claude-code": claudeTranscript, codex: codexTranscript, antigravity: agyTranscript,
  pi: piTranscript, opencode: opencodeTranscript, dsh: dshTranscript, cursor: cursorTranscript,
};
const activeSessions = {
  "claude-code": env => env.CLAUDE_CODE_SESSION_ID,
  codex: env => env.CODEX_THREAD_ID,
};
export const adapters = {
  hermes: { preserveEngineSession: true, transcript: hermesTranscript, syncHistory: hermesSync, lockPersonal: hermesLock, seal: hermesSeal },
};

for (const [name, host] of Object.entries(hosts)) {
  const reader = historyReaderFor(name);
  if (host.history === false) continue;
  if (!Object.hasOwn(formats, reader)) throw new Error("Invalid history reader registration: " + name);
  adapters[name] = historySource(name, formats[reader], activeSessions[name]);
}

export const pluginHosts = historyHosts;
