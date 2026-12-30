/**
 * ProfileStore protects the selected target and the original applicant.
 * Updates are atomic and recheck the snapshot under lock. Credentials and
 * pending proofs stay local to the original owner.
 */
export const ProfileStore = {
  profiles: ["approve", "fingerprint", "hasLegacyProfile", "load", "select", "selectLocal", "update", "withJoinLock", "withSubmission", "write"],
  configuration: ["fixedProfile", "overrides", "isConnected", "isLoopback", "loadConfig", "normalizeUrl", "readJsonObject", "resolveLang", "resolvePromptLang"],
  "pairing-store": ["loadPairing", "savePairing"],
  "application-store": ["discardApplications", "pairingPath", "removePairing", "records", "savePrivate", "saveRecords"],
  "local-identity": ["deviceName", "existingAbsDir", "isInsideDir", "gitUserEmail", "gitUserName", "readProfiles", "writeClientConfig"],
};

/** Local evidence and checkpoints are scoped to the active session and device. */
export const LocalState = {
  "session-store": [
    "importMarker", "pendingProjectImports", "withImportMarker",
    "applyConnectionScope", "claimWarning", "connectionKey", "consumeSubagentBridgeCall", "engineSessionIdFor", "ensureConnectionScope",
    "ledgerOf", "mergeLedger", "mutateState", "nextEngineSessionId", "readState", "readStateDetail",
    "recordSubagentBridgeCall", "recordTurnAuth", "rememberPrompt", "toolRefreshFile", "pruneState", "replaceEngineIdentity", "requestToolRefresh", "sessionIdFor", "updateState",
  ],
  "session-data": ["emptyLedger"],
  "consolidation-store": [
    "consolidateStatePath", "mutateConsolidationEntry", "readConsolidationEntry", "retryDelay", "storageBackoff",
  ],
  "history-manifest": ["adoptManifests", "importReminders"],
  "history-store": [
    "atomicJson", "consumePreview", "importLocation", "directoryForImport", "hasCheckpoint", "importDeviceId", "localTasks", "manifestPath",
    "previousCheckpoint", "readJson", "statSync",
  ],
  "history-workspaces": ["workspaceAnchors", "anchorSpelling", "readWorkspaceBrief", "safeLabel"],
  "history-fields": ["readControl", "writeControl"],
  repository: ["tracked"],
  git: ["gitOutput", "checkoutEvidence", "localFolder", "localLinks", "discoverRepositories"],
  tokens: ["clipToTokens", "estimateHistoryTokens", "estimateTokens", "safeSliceEnd"],
};
