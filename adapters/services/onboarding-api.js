// The service boundary exposes capabilities only. Historical wire helpers
// stay importable at their old installed paths, outside these bindings.
import { approvalReceipt, storedReceipt } from "../../compat/approval-binding.js";
import { createHash } from "node:crypto";
import { includesCredential, isConnectionCode, signInAction, signInCommand as previousAction } from "./invitations/input-format.js";
import { decodeInviteEngine, extractInviteCode, isWorkspaceInvite, resolveInvitation as parse } from "./invitations/invite-code.js";
import { connectorHint, usesBrowserIdentity, serviceFor as protocolFor, accessClaims as claimsFor,
  credentialStatus as checkCredential, invitationPage as page } from "./service.js";
import { exchangeInvitation as submit } from "./invitations/invite-exchange.js";
import { approvalReader, claimActions, grantResult, previewDetails, reviewDecision, verifiedCallback } from "./results.js";
import { openHostedReview, preview as readPreview } from "./website.js";

export { containsPrivateInput, hasPermanentKey } from "./invitations/input-format.js";
export { invitationForAssistant } from "./invitations/invite-code.js";
export { savedIdentity } from "./invitations/invite-exchange.js";
export { browserAccess, transportWarning } from "./website.js";
import { requestBinding, matchesClaim as matches, verifyBinding } from "./registry.js";
export { targetSnapshot as selectTarget, targetUnchanged } from "./registry.js";

export const claimBinding = (...args) => approvalReceipt(requestBinding(...args));
export const restoreBinding = (config, marker, env) => approvalReceipt(verifyBinding(config, storedReceipt(marker), env));
export const matchesClaim = (config, row, env) => matches(config, storedReceipt(row), env);
export { connectionEntry, connectorHint, envHint, identityTarget,
  keyLimit, label, matchesTarget, ownerHint, projectAccess, visibleIdentity } from "./service.js";
export { signInAction as signInCommand };

export function serviceFor(...args) {
  const service = protocolFor(...args);
  return Object.freeze({ ...approvalReader(service), canReuseSubject: service.canReuseSubject,
    authorizationHint: connectorHint(service.web), listApplications: service.listApplications });
}

export const accessClaims = (...args) => claimActions(claimsFor(...args));

export function credentialStatus(config, target, fetchImpl, signal, onVerified) {
  return checkCredential(config, target, fetchImpl, signal, verifiedCallback(onVerified));
}

export async function preview(...args) {
  return previewDetails(await readPreview(...args));
}

export async function requestReview(...args) {
  const review = await openHostedReview(...args);
  if (review.failure) return { failure: review.failure };
  if (review.legacy) return { legacy: true };
  return { url: review.url, finish: review.finish,
    readDecision: async active => reviewDecision(await review.readDecision(active)) };
}

// Bind actions to the selected invitation. The service protocol, decoded
// envelope, endpoint paths and provider-specific errors stay in this closure.
function invitationActions({ service, targetUrl, code, device, invitation }) {
  return Object.freeze({
    canSignIn: Boolean(service.claims),
    canReuseSubject: service.canReuseSubject,
    supportsMemberReview: service.supportsMemberReview,
    collectProfile: service.collectProfile,
    checkExisting: service.checkExisting,
    matchesAddress: service.matchesAddress,
    requiresProof: service.requiresProof,
    requiresPairing: service.requiresPairing,
    validateReply: service.validateReply,
    status: service.status,
    binding: Object.freeze(approvalReceipt(service.binding)),
    acceptsReceipt: row => service.acceptsReceipt(storedReceipt(row)),
    verify(data, kind, key, fetchImpl, signal, onVerified) {
      return service.verify(data, kind, key, fetchImpl, signal, verifiedCallback(onVerified));
    },
    async preview(value, ...params) {
      if (value !== code) return { kind: "mismatch" };
      const { kind, data, binding, title, labels } = await service.preview(code, ...params);
      return kind === "ready" ? { kind, data: previewDetails(data), binding: approvalReceipt(binding), title, labels } : { kind };
    },
    page(target, value, expected, pair) {
      if (target !== targetUrl || value !== code) return null;
      return page(service, targetUrl, code, expected, pair);
    },
    async exchange(options) {
      if (options.target !== targetUrl || options.code !== code || options.device !== device) {
        return { problem: "changed", definitive: true };
      }
      const reply = await submit({ ...options, service });
      if (!reply.problem) return { data: grantResult(reply.data) };
      // The previous client handles a rejected existing credential before
      // interpreting service-specific refusal codes. Preserve that ordering.
      const problem = reply.problem === "rejected" && options.key ? "rejected" : service.exchangeFailure(reply, {
        device, sentAuth: Boolean(options.key), preview: options.preview, invitation,
      });
      return { problem, reason: reply.reason, definitive: reply.definitive };
    },
  });
}

export const invitationPage = (service, ...args) => service.page(...args);
export const exchangeInvitation = options => options.service.exchange(options);

export function resolveInvitation(...args) {
  const input = parse(...args);
  if (input.ok === false) return { ok: false, message: input.message };
  const { targetUrl, signIn, membershipOnly, reuseSelected, code, device, invitation, reviewSecret } = input;
  if (input.pair) {
    return { targetUrl, signIn, membershipOnly, reuseSelected, pair: signIn ? signInAction : input.pair,
      ...(input.address && { address: true, canSignIn: Boolean(input.service.claims) }) };
  }
  return { targetUrl, signIn, membershipOnly, code, device, invitation, reviewSecret,
    service: invitationActions(input) };
}

// Existing requests must match across upgrades without exposing their
// transport spelling to the application or host.
export function requestContext(code) {
  return createHash("sha256").update(code === signInAction ? previousAction : code).digest("hex");
}

export function needsLocalIdentity(code) {
  return !usesBrowserIdentity(code) && !extractInviteCode(code);
}

// Private input may contain a personal grant but never a project invitation.
export function privateCodeTarget(code) {
  return isConnectionCode(code) && !isWorkspaceInvite(code) ? decodeInviteEngine(code) : null;
}

export { decodeInviteEngine as grantTarget };

// Preserve the existing MCP result schema, with no raw claims or secrets.
const publicFields = ["status", "project_id", "project_name", "space_name", "access", "require_approval",
  "submitted", "target_verified", "browser_requested", "session_recording"];

export function publicJoinResult(data) {
  const result = Object.fromEntries(publicFields.filter(k => ["string", "boolean"].includes(typeof data[k]))
    .map(k => [k, data[k]]));
  return Object.keys(result).length && !includesCredential(result) ? result : null;
}
