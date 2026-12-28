/**
 * HostAdapter accepts native input. User text, tool parameters and replayed
 * turns are distinct. Session events carry an id, optional turn, cwd, source
 * and transcript. An absent turn is never evidence of a user's consent.
 */
export const HostAdapter = {
  credentials: ["redactInvitation", "includesCredential", "includesCredentialFragment", "redactInviteCodes",
    "isSetupMessage", "isMemoryCleanupTool", "hasMemoryCleanupCall", "omitMemoryCleanupTurns"],
  installation: ["pluginVersion", "historySkill", "startPersonal"],
  "host-input": ["hostLocale", "literalInput", "promptSession", "sessionEvent", "setupEvent", "stripHostWrappers", "unpackCommand"],
  presentation: ["neutralizeFenceTokens", "render", "renderLive", "summaryLine"],
};

/**
 * Interaction presents a bound choice. Only the originating host or its
 * personal review page can supply a selection. No choice is not approval.
 */
export const Interaction = {
  interaction: ["askWorkspace", "reviewWorkspace", "askRecording", "presentReview", "profileActions", "profilePrompt", "switchOptions"],
  review: ["requestReview", "startReview"],
  authorization: ["cancelPairing", "pairingStatus", "waitForPairing", "presentPairing", "projectReply", "reviewMarker"],
  browser: ["openReview", "openWebsite"],
  "history-choice": ["askPerson", "importQuestion", "reviewQuestion"],
};

/** TranscriptReader lists in-scope metadata before opening selected turns. */
export const TranscriptReader = {
  "history-readers": ["readSnapshot", "sourceState"],
  "history-catalog": ["activityMtime", "discover", "hosts", "stamp", "within"],
  "history-inputs": ["adapters", "pluginHosts"],
};
