// Pure decisions shared by setup, status, hooks and history import. The host
// supplies intent, the service adapter supplies verified facts. No I/O here.
export function sameIdentity(expected, actual) {
  const id = actual?.subject?.id;
  return typeof id === "string" && !!id.trim() && !actual.management &&
    (!expected.subject || expected.subject === id) &&
    (!expected.spaceId || expected.spaceId === actual.space_id);
}

export function connectionAction({ saved, target, hasKey, pending, canChoose,
  invitation, browserPair, requiresReview, credential }) {
  if (target && saved && target !== saved) return canChoose ? "choose" : "blocked";
  if (pending) return "blocked";
  if (!invitation && hasKey) {
    if (!credential) return "verify";
    if (credential === "verified") return "reuse";
    if (credential !== "rejected") return "blocked";
  }
  if (browserPair) return "pair";
  if (!hasKey && requiresReview) return "review";
  return "redeem";
}

export function writable(project) {
  return Boolean(project?.id && !project.archived_at &&
    (project.access === "admin" || project.access === "member"));
}

// A list (including []) is a prior promise. Only the service can lift it,
// following the person's approval. A missing or malformed scope is unknown.
export function recordingBlock(scope, projects, projectId) {
  if (typeof scope?.outside_projects !== "boolean" ||
      !(scope.project_ids === null || Array.isArray(scope.project_ids))) return "scope";
  if (!Array.isArray(projects)) return "identity";
  if (projectId === undefined) return "unresolved";
  if (projectId === null) return scope.outside_projects ? null : "outside";
  if (!projects.some(p => p?.id === projectId && writable(p))) return "read_only";
  return scope.project_ids === null || scope.project_ids.includes(projectId) ? null : "excluded";
}
