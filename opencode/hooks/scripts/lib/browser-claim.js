// Reuse only a challenge bound to the same installation, target and
// invitation. Its expiry is unrelated to a submitted application.
import { randomBytes } from "node:crypto";
import { requestContext } from "./onboarding-api.js";
import { keyLimit } from "./onboarding-api.js";
import { claimBinding, restoreBinding } from "./onboarding-api.js";
import { digest as hash, baseline } from "./pending-join.js";

export function prepareClaim(request, code, config, env, expected, auth, state) {
  const binding = claimBinding(config, request.target, env, request.connectionRequest);
  if (!binding) return null;
  const context = requestContext(code);
  const labels = hash(JSON.stringify([expected.expectedTarget, expected.expectedProject]));
  if (!state.verifier || !(state.until > Date.now()) || state.baseline !== baseline(config) || state.context !== context ||
      restoreBinding(config, state, env)?.server !== request.target || state.labels !== labels) {
    state = { verifier: randomBytes(32).toString("hex"), context, ...binding, labels,
      project: request.project, connectionRequest:request.connectionRequest,
      connectionRef:request.connectionRequest ? code : undefined, rejected: auth === "rejected", origin: expected.origin,
      baseline: baseline(config), until: Date.now() + 600000,
      independent: Boolean(config.independent) };
  }
  return state;
}

export function browserStatus(config, state, live) {
  if (state.baseline !== baseline(config) || !(state.until > Date.now())) return null;
  if (state.reply && state.review && live) return { connection: "pending", next: "Confirm or cancel the project invitation in the original conversation." };
  if ((state.review && live) || state.verifier) {
    return { connection: "pending", stage: "awaiting_confirmation", session_recording: "not_verified",
      next: "Ask only for confirmation on the EverOS page. No technical details, links or check-in request." };
  }
  if (state.failure === "select") return { connection: "needs_confirmation", next: "Verified a different identity. Open saved connections to choose it or keep the current target." };
  if (state.failure === "key_limit") return { connection: "key_limit", next: keyLimit };
  if (state.failure) return { connection: "not_authorized", next: "The request could not be completed. Check the identity and service before starting again." };
  return null;
}
