import { sendHttp } from "#everos/http";
// Backend response formats end here. The application decides whether to
// proceed, ask for identity, keep a receipt, or leave the connection alone.
import { label, matchesTarget, verifyConnection } from "./identity.js";

async function inviteRequest(target, deployment, action, body, key, fetchImpl, signal) {
  if (deployment.requiresAccount && !key) return { error: "sign_in_required" };
  const prefix = deployment.invitationPrefix;
  const headers = { "content-type": "application/json" };
  if (key) headers.authorization = "Bearer " + key;
  const response = await sendHttp(target + "/api/v3/" + prefix + "/" + action, {
    method: "POST", redirect: "error", signal, headers, body: JSON.stringify(body),
  }, fetchImpl);
  const payload = await response.json().catch(() => null);
  return { status: response.status, unsupported: [404, 405].includes(response.status), error: payload?.error?.code ?? payload?.code,
    data: response.ok && payload?.data && typeof payload.data === "object" ? payload.data : null };
}

function progress(reply) {
  if (reply.error === "invite_denied") return { failure: "rejected" };
  if (reply.status === 401 || ["invite_revoked", "authorization_expired"].includes(reply.error)) {
    return { failure: "revoked" };
  }
  if (reply.status === 403 && reply.error === "pending_approval") return { failure: "pending_approval" };
  return { data: normalized(reply.data) };
}

function normalized(data) {
  if (data?.status === "confirming") return { ...data, status: "pending_approval" };
  if (data?.status === "denied") return { ...data, status: "rejected" };
  return data;
}

// These fields are persisted in legacy application receipts. Old readers
// understand paired, while other deployments must match their own binding.
function receiptBinding({ id, legacyPaired }) {
  if (typeof legacyPaired === "boolean") return { paired: legacyPaired };
  return { deployment: id };
}

function acceptsReceipt(binding, row) {
  if (Object.hasOwn(binding, "deployment")) {
    return !Object.hasOwn(row, "paired") && row.deployment === binding.deployment;
  }
  // Pre-pairing clients persisted instance receipts without a discriminator.
  return !Object.hasOwn(row, "deployment") &&
    (Object.hasOwn(row, "paired") ? row.paired : false) === binding.paired;
}

export function invitationProtocol(deployment, target) {
  const scoped = deployment.receiptScope === "space";
  const binding = receiptBinding(deployment);
  const invite = (action, body, key, fetchImpl, signal) =>
    inviteRequest(target, deployment, action, body, key, fetchImpl, signal);

  function describePreview(response, expected, verified) {
    if (deployment.requiresAccount && (response.error === "target_mismatch" || response.unsupported)) {
      return { kind: "sign_in" };
    }
    if (response.unsupported) return { kind: "legacy" };
    const data = normalized(response.data);
    if (!data || typeof data.require_approval !== "boolean" ||
        ["requires_sign_in", "needs_name"].some(field => Object.hasOwn(data, field) && typeof data[field] !== "boolean")) {
      return { kind: "unavailable" };
    }
    const { project_id: id, project_name: projectName, subject_id: subject } = data;
    if ((deployment.projectOnly || id != null || projectName != null) && (!label(id) || !label(projectName))) {
      return { kind: "unavailable" };
    }
    if (scoped && (!label(data.space_id) || data.space_id !== verified?.space_id)) return { kind: "unavailable" };
    // A missing subject is valid for an anonymous preview. Empty or malformed
    // assertions never authenticate, even when the other fields look valid.
    if (subject != null && (typeof subject !== "string" || !subject.trim() || subject !== verified?.subject?.id)) {
      return { kind: "unavailable" };
    }
    if (!matchesTarget(expected, target, data, scoped)) return { kind: "mismatch" };
    const name = scoped && label(data.space_name);
    return { kind: "ready", data, binding, title: name || target,
      labels: name ? { space_name: name } : {} };
  }

  return {
    browserLogin: Boolean(deployment.browserLogin),
    web: deployment.web ?? null,
    linkInvites: Boolean(deployment.linkInvites),
    acceptsForm: Boolean(deployment.acceptsForm),
    supportsMemberReview: Boolean(deployment.review?.preview),
    canReuseSubject: id => !deployment.bootstrapSubject || id !== deployment.bootstrapSubject,
    collectProfile: Boolean(deployment.acceptsForm),
    checkExisting: Boolean(deployment.checkExisting),
    listApplications: Boolean(deployment.listApplications),
    claims: deployment.claims,
    binding, invite, describePreview,
    acceptsReceipt: row => acceptsReceipt(binding, row),
    matchesAddress: expected => scoped || matchesTarget({ expectedTarget: expected.expectedTarget }, target, {}, false),
    async preview(code, key, expected, verified, fetchImpl, signal) {
      if (deployment.requiresAccount && !key) return { kind: "sign_in" };
      return describePreview(await invite("preview", { code }, key, fetchImpl, signal), expected, verified);
    },
    async progress(row, key, fetchImpl, signal) {
      const body = row.proof ? { proof: row.proof } : { request_id: row.request_id };
      return progress(await invite("status", body, row.proof ? null : key, fetchImpl, signal));
    },
    requiresProof: (device, data) => scoped || device || data.kind === "device" || Boolean(data.space_id),
    bindCode: (invitation, payload, code) => invitation || (deployment.bindProject && payload?.k === "project" ? code : null),
    route: device => !deployment.enabled ? null : (device && deployment.deviceRoute || deployment.invitationPrefix + "/redeem"),
    requiresPairing: device => Boolean(deployment.requiresAccount && !device),
    validateReply: (data, sentAuth) => !deployment.expectsReusedKey || !sentAuth || data.key_reused,
    verify: (data, device, key, fetchImpl, signal, onVerified) => verifyConnection({
      target, data, device: device || (!scoped && data.kind === "device"),
      requireSpace: scoped, projectClaim: !scoped && device && Boolean(data.project_id),
      requireReusedProjectKey: deployment.expectsReusedKey ||
        (deployment.requireReuseForScopedReply && Boolean(data.space_id)),
      key, fetchImpl, signal, onVerified,
    }),
    status(data, device) {
      if (data.status === "confirming" && deployment.acceptsConfirming) return "pending_approval";
      if (data.status == null && !device && deployment.legacyStatus) return "joined";
      return data.status;
    },
    projectConstraints(preview, supportsApplication) {
      if (!preview || (!supportsApplication && !deployment.bindProject)) return {};
      return { expected_project_id: preview.project_id, expected_project_name: preview.project_name,
        ...(scoped ? { expected_space_id: preview.space_id, expected_space_name: preview.space_name } : {}) };
    },
    exchangeFailure(reply, { device, sentAuth, preview, invitation }) {
      if (preview && ["target_mismatch", "invitation_target_mismatch"].includes(reply.reasonCode)) return "changed";
      if (reply.reasonCode === "key_limit") return "limit";
      if (sentAuth && device && reply.problem === "other_person") return "other_person";
      if (sentAuth && device && deployment.verifyDeviceMismatch) {
        if (reply.reasonCode === "target_mismatch") return "verify_rejected_key";
        if (reply.code === "code_invalid") return "invalid_grant";
      }
      if (sentAuth && invitation && reply.code === "target_mismatch") return "sign_in";
      return reply.problem;
    },
  };
}
