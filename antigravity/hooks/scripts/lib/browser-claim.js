// Reuse only a challenge bound to the same installation, target and
// invitation. Its expiry is unrelated to a submitted application.
import { randomBytes } from "node:crypto";
import { requestContext } from "./onboarding-api.js";
import { keyLimit } from "./onboarding-api.js";
import { claimBinding, restoreBinding } from "./onboarding-api.js";
import { digest as hash, baseline } from "./pending-join.js";

// Terminal markers contain no verifier, raw request, browser URL with a proof, or key.
// Never infer server expiry from a local clock, a network error or a missing grant.
const localWindow = 600000;
export function closedClaim(state, failure) {
  const { baseline, context, server, web, approvalBinding } = state;
  return { baseline, context, server, web, ...(approvalBinding && { approvalBinding }), connectionRequest: true,
    failure, until: Date.now() + localWindow };
}

function confirmationIssue(config, state, env) {
  if (!state.connectionRequest || state.baseline !== baseline(config)) return null;
  const stage = state.verifier && state.until <= Date.now() ? "confirmation_timeout" : state.failure;
  if (stage !== "confirmation_timeout" && stage !== "confirmation_expired") return null;
  const web = restoreBinding(config, state, env)?.web;
  if (!web) return null;
  const note = stage === "confirmation_expired" ? "EverOS reported that this confirmation expired."
    : "The local confirmation ended. The server result is unknown. Do not claim it expired.";
  return { connection: stage === "confirmation_expired" ? "not_authorized" : "unverified", stage, console_url: web,
    next: note + " Never reuse the previous link. For a new console message use everos_join once with its exact link. " +
      "If already confirmed, check the result first. Otherwise ask for a fresh connection message from " + web };
}

export function prepareClaim(request, code, config, env, expected, auth, state) {
  const binding = claimBinding(config, request.target, env, request.connectionRequest);
  if (!binding) return null;
  const context = requestContext(code);
  if (request.connectionRequest && state.connectionRequest && state.context === context) {
    const issue = confirmationIssue(config, state, env);
    if (issue) return { blocked: issue.next, issue:issue.stage, console_url:issue.console_url };
  }
  if (state.verifier && state.until > Date.now() && state.baseline === baseline(config) &&
      state.origin && state.origin !== expected.origin && (request.connectionRequest || state.connectionRequest)) {
    return { blocked: "Another chat is confirming a connection. Finish or cancel it in that chat first." };
  }
  const labels = hash(JSON.stringify([expected.expectedTarget, expected.expectedProject]));
  if (!state.verifier || !(state.until > Date.now()) || state.baseline !== baseline(config) || state.context !== context ||
      restoreBinding(config, state, env)?.server !== request.target || state.labels !== labels) {
    state = { verifier: randomBytes(32).toString("hex"), context, ...binding, labels,
      project: request.project, connectionRequest:request.connectionRequest,
      connectionRef:request.connectionRequest ? code : undefined, rejected: auth === "rejected", origin: expected.origin,
      baseline: baseline(config), until: Date.now() + localWindow,
      independent: Boolean(config.independent) };
  }
  return state;
}

export function browserStatus(config, state, live, env) {
  const issue = confirmationIssue(config, state, env);
  if (issue && (state.verifier || state.until > Date.now())) return issue;
  if (state.baseline !== baseline(config) || !(state.until > Date.now())) return null;
  if (state.reply && state.review && live) return { connection: "pending", next: "Confirm or cancel the project invitation in the original conversation." };
  if ((state.review && live) || state.verifier) {
    const web = state.connectionRequest && restoreBinding(config, state, env)?.web;
    return { connection: "pending", stage: "awaiting_confirmation", session_recording: "not_verified",
      next: state.connectionRequest
        ? "For a new console link not yet handled, call everos_join once with that exact link even if a previous request is pending. " +
          "Pending only describes local progress. Never reuse a link from an earlier reply. If the user reports expiry, ask for a new message from " + (web || "the original console") + ". " +
          "For this attempt use only the current confirmation action. Ask the person to sign in if prompted and say 连接好了 after confirming in EverOS."
        : "Ask the person to confirm in EverOS. Use the supplied clickable confirmation control if the page did not open. Invite them to say “连接好了” or “I’ve confirmed” in this chat for a status check. The reply never grants access. Do not resubmit." };
  }
  if (state.failure === "select") return { connection: "needs_confirmation", next: "Verified a different identity. Open saved connections to choose it or keep the current target." };
  if (state.failure === "key_limit") return { connection: "key_limit", next: keyLimit };
  if (state.failure) return { connection: "not_authorized", next: "The request could not be completed. Check the identity and service before starting again." };
  return null;
}
