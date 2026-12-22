/** Static imports keep each installed history bundle independent of other plugins. */
import * as claudeTranscript from "../../claude-code/hooks/scripts/lib/transcript.js";
import * as codexTranscript from "../../codex/hooks/scripts/lib/transcript.js";
import * as agyTranscript from "../../antigravity/hooks/scripts/lib/transcript.js";
import * as piTranscript from "../../pi/hooks/scripts/lib/transcript.js";
import * as opencodeTranscript from "../../opencode/hooks/scripts/lib/transcript.js";
import * as dshTranscript from "../../dsh/hooks/scripts/lib/transcript.js";
import * as cursorTranscript from "../../cursor/hooks/scripts/lib/transcript.js";

import { syncHistory as claudeSync } from "../../claude-code/hooks/scripts/lib/sync-history.js";
import { syncHistory as codexSync } from "../../codex/hooks/scripts/lib/sync-history.js";
import { syncHistory as agySync } from "../../antigravity/hooks/scripts/lib/sync-history.js";
import { syncHistory as piSync } from "../../pi/hooks/scripts/lib/sync-history.js";
import { syncHistory as opencodeSync } from "../../opencode/hooks/scripts/lib/sync-history.js";
import { syncHistory as dshSync } from "../../dsh/hooks/scripts/lib/sync-history.js";
import { syncHistory as cursorSync } from "../../cursor/hooks/scripts/lib/sync-history.js";

import { lockPersonal as claudeLock, seal as claudeSeal } from "../../claude-code/hooks/scripts/lib/session.js";
import { lockPersonal as codexLock, seal as codexSeal } from "../../codex/hooks/scripts/lib/session.js";
import { lockPersonal as agyLock, seal as agySeal } from "../../antigravity/hooks/scripts/lib/session.js";
import { lockPersonal as piLock, seal as piSeal } from "../../pi/hooks/scripts/lib/session.js";
import { lockPersonal as opencodeLock, seal as opencodeSeal } from "../../opencode/hooks/scripts/lib/session.js";
import { lockPersonal as dshLock, seal as dshSeal } from "../../dsh/hooks/scripts/lib/session.js";
import { lockPersonal as cursorLock, seal as cursorSeal } from "../../cursor/hooks/scripts/lib/session.js";

import {
  hermesTranscript,
  lockPersonal as hermesLock,
  seal as hermesSeal,
} from "./hermes-sync.mjs";

import { scanToTaggedMessages } from "../../cursor/hooks/scripts/lib/generic-transcript.js";
import { syncSnapshot } from "./snapshot-sync.mjs";

const workbuddyTranscript = { scanToTaggedMessages };

export const adapters = {
  qwenwork: {
    transcript: claudeTranscript, syncHistory: syncSnapshot.bind(null, "qwenwork", claudeTranscript),
    lockPersonal: claudeLock, seal: claudeSeal,
  },
  workbuddy: {
    transcript: workbuddyTranscript, syncHistory: syncSnapshot.bind(null, "workbuddy", workbuddyTranscript),
    lockPersonal: claudeLock, seal: claudeSeal,
  },
  "claude-code": { transcript: claudeTranscript, syncHistory: claudeSync, lockPersonal: claudeLock, seal: claudeSeal },
  codex: { transcript: codexTranscript, syncHistory: codexSync, lockPersonal: codexLock, seal: codexSeal },
  antigravity: { transcript: agyTranscript, syncHistory: agySync, lockPersonal: agyLock, seal: agySeal },
  pi: { transcript: piTranscript, syncHistory: piSync, lockPersonal: piLock, seal: piSeal },
  opencode: { transcript: opencodeTranscript, syncHistory: opencodeSync, lockPersonal: opencodeLock, seal: opencodeSeal },
  dsh: { transcript: dshTranscript, syncHistory: dshSync, lockPersonal: dshLock, seal: dshSeal },
  hermes: {
    transcript: hermesTranscript, syncHistory: syncSnapshot.bind(null, "hermes", hermesTranscript),
    lockPersonal: hermesLock, seal: hermesSeal,
  },
  cursor: { transcript: cursorTranscript, syncHistory: cursorSync, lockPersonal: cursorLock, seal: cursorSeal },
};

export const pluginHosts = Object.keys(adapters);
