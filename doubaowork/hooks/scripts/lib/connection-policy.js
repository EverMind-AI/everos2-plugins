// Pure decisions shared by setup, status, hooks and history import. The host
// supplies intent, the service adapter supplies verified facts. No I/O here.
export function sameIdentity(expected, actual) {
  const id = actual?.subject?.id;
  return typeof id === "string" && !!id.trim() && !actual.management &&
    (!expected.subject || expected.subject === id) &&
    (!expected.spaceId || expected.spaceId === actual.space_id);
}

// A missing fact blocks a write. The next step can be a read, a trusted
// choice or a commit. The plan contains no credentials or invitation text.
export function connectionDecision({ saved, target, hasKey, pending, canChoose, invitation,
  browserPair, requiresReview, credential, reviewed = false, current = true }) {
  const plan = (action, reason, next, scope = "none") => ({
    action, reason, target: target ?? null, scope, next,
    ...(action === "ASK_USER" && { choices: [next, "cancel"] }),
  });
  if (!current) return plan("BLOCK", "changed", "blocked");
  if (target && saved && target !== saved) return canChoose
    ? plan("ASK_USER", "different_target", "choose", "assistant")
    : plan("BLOCK", "different_target", "blocked");
  if (pending) return plan("BLOCK", "pending_choice", "blocked");
  if (!invitation && hasKey) {
    if (!credential) return plan("BLOCK", "identity_required", "verify");
    if (credential === "verified") return plan("REUSE", "verified", "reuse", "assistant");
    if (credential !== "rejected") return plan("BLOCK", credential, "blocked");
  }
  if (browserPair) return plan("ASK_USER", "sign_in", "pair", "assistant");
  if (requiresReview && !reviewed) return plan("BLOCK", "preview_required", "review");
  if (!target) return plan("BLOCK", "missing_target", "blocked");
  return plan("COMMIT", reviewed ? "verified_invitation" : "requested",
    "redeem", invitation && hasKey ? "membership" : "assistant");
}

// Preserve the action vocabulary consumed by older installed helpers.
export const connectionAction = facts => connectionDecision(facts).next;

export function validScope(scope) {
  return typeof scope?.outside_projects === "boolean" &&
    (scope.project_ids === null || (Array.isArray(scope.project_ids) &&
      scope.project_ids.every(id => typeof id === "string" && !!id.trim())));
}

// Host choice, confirmation and re-check are independent facts. A tool
// argument is never supplied as the choice or as proof of a current target.
export function recordingChoice(setting, scope, choice, current = false) {
  const plan = (action, reason, field = "", value = false) => ({
    action, reason, setting: field, value, update: action === "COMMIT" ? { [field]: value } : {},
  });
  if (!validScope(scope) || !["outside_projects", "writable_projects"].includes(setting)) {
    return plan("BLOCK", "unverified");
  }
  const outside = setting === "outside_projects";
  if (!outside && scope.project_ids === null) return plan("REUSE", "already_enabled");
  const field = outside ? setting : "use_all_writable_projects";
  const value = outside ? !scope.outside_projects : true;
  if (choice == null) return plan("ASK_USER", "shared_credential", field, value);
  if (choice === "cancel") return plan("BLOCK", "cancelled", field, value);
  if (["changed", "unanswered", "busy", "timed_out"].includes(choice)) return plan("BLOCK", choice, field, value);
  if (choice !== "accept") return plan("BLOCK", "unsupported", field, value);
  return current ? plan("COMMIT", "confirmed", field, value) : plan("BLOCK", "changed", field, value);
}

export function writable(project) {
  return Boolean(project?.id && !project.archived_at &&
    (project.access === "admin" || project.access === "member"));
}

// Membership must be a single complete snapshot. A known row on an
// unfinished page is not enough: another row could conflict with it.
function validMembership(rows) {
  if (!Array.isArray(rows)) return false;
  const seen = new Set();
  for (const row of rows) {
    if (typeof row?.id !== "string" || !row.id.trim() || seen.has(row.id) ||
        !["admin", "member", "viewer"].includes(row.access)) return false;
    seen.add(row.id);
  }
  return true;
}

export function verifiedProjects(me) {
  if (!sameIdentity({}, me) || (me.management !== undefined && me.management !== false) ||
      me.has_more || me.next_cursor || !validMembership(me.projects)) return null;
  return me.projects;
}

// A list (including []) is a prior promise. Only the service can lift it,
// following the person's approval. A missing or malformed scope is unknown.
export function recordingBlock(scope, membership, projectId) {
  if (!validScope(scope)) return "scope";
  // Older callers pass the list only. New calls retain the pagination flags.
  const projects = Array.isArray(membership)
    ? (validMembership(membership) ? membership : null) : verifiedProjects(membership);
  if (!projects) return "identity";
  if (projectId === undefined) return "unresolved";
  if (projectId === null) return scope.outside_projects ? null : "outside";
  if (!projects.some(p => p?.id === projectId && writable(p))) return "read_only";
  return scope.project_ids === null || scope.project_ids.includes(projectId) ? null : "excluded";
}

// A profile edit alone proves neither that the person switched nor that
// the previous applicant still controls this assistant.
export function changedApplication(config, receipt) {
  if (config.profileError || config.needsApproval || !config.url || !config.key) return "hold";
  if (config.url !== receipt.server) return "remove";
  const present = value => typeof value === "string" && Boolean(value.trim());
  if (!present(config.subject) || !present(receipt.subject_id)) return "hold";
  if (config.subject !== receipt.subject_id) return "remove";
  if ((config.spaceId ?? null) !== (receipt.space_id ?? null)) {
    return present(config.spaceId) && present(receipt.space_id) ? "remove" : "hold";
  }
  // Never overwrite an updated credential with an earlier delivery.
  if (receipt.candidate || receipt.received || receipt.rejected) return "hold";
  return "verify";
}
