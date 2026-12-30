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

const PROJECT_MODES = new Set(["collab", "readonly", "off"]);

export function validScope(scope) {
  if (typeof scope?.outside_projects !== "boolean") return false;
  const modes = scope.project_modes;
  if (!modes || typeof modes !== "object" || Array.isArray(modes)) return false;
  return Object.entries(modes).every(
    ([id, mode]) => typeof id === "string" && !!id.trim() && PROJECT_MODES.has(mode)
  );
}

// Host choice, confirmation and re-check are independent facts. A tool
// argument is never supplied as the choice or as proof of a current target.
export function recordingChoice(setting, scope, choice, current = false) {
  const plan = (action, reason, field = "", value = false) => ({
    action, reason, setting: field, value, update: action === "COMMIT" ? { [field]: value } : {},
  });
  if (!validScope(scope) || setting !== "outside_projects") {
    return plan("BLOCK", "unverified");
  }
  const field = "outside_projects";
  const value = !scope.outside_projects;
  if (choice == null) return plan("ASK_USER", "account_setting", field, value);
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

// Effective per-project mode capped by live membership access.
export function effectiveProjectMode(scope, project) {
  if (!project || project.archived_at) return "off";
  const explicit = scope?.project_modes?.[project.id];
  if (!writable(project)) return explicit === "off" ? "off" : "readonly";
  return PROJECT_MODES.has(explicit) ? explicit : "collab";
}

// Pure recall vs capture decision. Non-project and per-project settings are
// strictly independent: readonly and off projects never fall back to personal.
export function memoryPolicy(scope, membership, projectId) {
  if (!validScope(scope)) return { canRecall: false, canCapture: false, mode: null, reason: "scope" };
  const projects = Array.isArray(membership)
    ? (validMembership(membership) ? membership : null) : verifiedProjects(membership);
  if (!projects) return { canRecall: false, canCapture: false, mode: null, reason: "identity" };
  if (projectId === undefined) return { canRecall: false, canCapture: false, mode: null, reason: "unresolved" };
  if (projectId === null) {
    return scope.outside_projects
      ? { canRecall: true, canCapture: true, mode: "personal", reason: null }
      : { canRecall: false, canCapture: false, mode: "off", reason: "outside" };
  }
  const proj = projects.find(p => p?.id === projectId && !p.archived_at);
  if (!proj) return { canRecall: false, canCapture: false, mode: "off", reason: "read_only" };
  const mode = effectiveProjectMode(scope, proj);
  if (mode === "collab") return { canRecall: true, canCapture: true, mode, reason: null };
  if (mode === "readonly") return { canRecall: true, canCapture: false, mode, reason: "read_only" };
  return { canRecall: false, canCapture: false, mode: "off", reason: "project_off" };
}

// Capture-side block reason: null when automatic capture is allowed.
export function recordingBlock(scope, membership, projectId) {
  return memoryPolicy(scope, membership, projectId).reason;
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

// A verified login proves access only. Never infer this conversation's routing
// from the linked project, or confuse permission to record with actual use.
function needsAttention(runtime) {
  return runtime.hooks === "untrusted" || ["reload_required","incomplete"].includes(runtime.automation?.installation);
}

export function personalMemory(scope, membership, sessionProject, runtime, paused) {
  if (sessionProject !== null) return;
  const policy = memoryPolicy(scope, membership, sessionProject);
  if (!policy.mode) return;
  if (paused || runtime.hooks === "disabled" || !policy.canCapture) return "off";
  if (needsAttention(runtime)) return;
  if (runtime.capture === "observed_in_session") return "captured";
  if (runtime.hooks === "trusted" && runtime.upload === true) return "enabled";
}

export function memoryReadiness(scope, membership, sessionProject, runtime, paused) {
  const policy = memoryPolicy(scope, membership, sessionProject);
  if (paused || runtime.hooks === "disabled") return "off";
  if (policy.mode === null) return "unverified";
  if (!policy.canRecall) return "off";
  if (needsAttention(runtime)) return "needs_attention";
  if (runtime.recall !== "observed_in_session") return "unverified";
  if (!policy.canCapture) return "read_only";
  return runtime.capture === "observed_in_session" ? "ready" : "unverified";
}
