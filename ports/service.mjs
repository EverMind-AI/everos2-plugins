/**
 * ServiceAdapter resolves a target and verifies the person, application and
 * access. Discovery must not redeem the invitation. Claims are single-use,
 * private and always checked against the original request.
 */
export const ServiceAdapter = {
  "transport": ["forwardMcp", "invokeTool", "isMissingCallingSession", "mcpFailure"],
  "input-format": ["parseSetupText", "validReviewLink", "includesCredential", "includesCredentialFragment", "redactInvitation", "redactInviteCodes"],
  "website": ["browserAccess", "transportWarning", "requestReview", "preview"],
  "target": ["selectTarget", "targetUnchanged", "claimBinding", "restoreBinding", "matchesClaim"],
  identity: [
    "connectionEntry", "credentialStatus", "envHint", "invitationPage", "keyLimit", "label",
    "matchesTarget", "ownerHint", "projectAccess", "serviceFor", "visibleIdentity", "identityTarget", "connectorHint",
  ],
  invitation: ["signInCommand", "invitationForAssistant", "containsPrivateInput", "hasPermanentKey", "privateCodeTarget", "grantTarget", "requestContext", "needsLocalIdentity", "publicJoinResult", "resolveInvitation"],
  exchange: ["exchangeInvitation", "savedIdentity"],
  claims: ["accessClaims"],
  capabilities: ["capabilityLine", "engineHostName", "probeEngineStatus", "supportsWorkQuery", "validCachedStatus"],
  errors: ["workspaceFailure", "errorHint", "recordingDenied", "serviceFailure", "writeRejected", "sessionConflict"],
};

/**
 * MemoryClient is scoped to one verified target. The service remains the
 * authority on access. Only approved history may reach a mutating operation.
 */
export const MemoryClient = {
  "memory-client": ["assistantScope", "createClient", "originalSessionPage", "deadline", "describeError"],
  projects: ["projectClient", "projectOperations", "projectSources"],
  "history-api": ["historyClient", "historyContext", "importClient", "reviewExcerpts"],
};
