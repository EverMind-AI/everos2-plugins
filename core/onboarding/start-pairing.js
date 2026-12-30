import { withJoinLock } from "#everos/profiles";
import { connectionCheck } from "./join-transaction.js";
import { normalizeUrl, overrides } from "#everos/configuration";
import { credentialStatus } from "#everos/identity";
import { claimBinding } from "#everos/target";
import { accessClaims } from "#everos/claims";
import { presentPairing } from "#everos/authorization";
import { afterJoin, useChinese } from "../connection/connection-summary.js";
import { applicationResult, findApplication, rememberCompletion } from "./pending-join.js";

const failure = message => ({ ok: false, message: "EverOS: " + message });
const paused = "Existing credentials were kept. Ask your assistant to open saved connections or connect separately.";

export async function startPairing(code, config, env, fetchImpl, signal, expected = {}, target) {
  const claims = accessClaims(config, target, env, /^[a-f0-9]{32}$/.test(code));
  if (!claims) return failure("Sign-in is unavailable for the selected service. " + paused);
  const request = claims.request(code, config, expected, env);
  const server = request.target;
  if (!request.available || !server || (target && server !== target) || (config.url && normalizeUrl(config.url) !== server && (config.key || overrides(env).address))) {
    return failure("Check the configured EverOS address" + (server ? " (" + server + ")" : "") + ". " + paused);
  }
  const pending = findApplication(config, server, code);
  if (pending) return { ok: true, pending: true, data: applicationResult(pending, pending.lastStatus ?? "pending_approval"),
    message: "EverOS: check the existing application with everos_status. No new request was submitted." };
  const current = connectionCheck(config, env, server);
  const auth = await credentialStatus(config, server, fetchImpl, signal);
  if (auth === "unverified") return failure("Cannot verify this service. Check your network or VPN and try again.");
  if (auth === "pending_approval") return { ...failure("Your request is still waiting for approval."), reason:"pending_approval" };
  if (auth === "management") return { ...failure("Use a personal connection from Settings → Assistant connections."), reason:"management" };
  // A team lookup can only confirm an existing membership. It cannot join or issue a key.
  if (auth === "verified" && (request.membershipOnly || request.connectionRequest)) {
    try {
      const { data, differentTarget, expired } = await request.membership(config.key, signal, fetchImpl);
      if (expired && request.connectionRequest) {
        const web = claimBinding(config, server, env, true)?.web;
        return {issue:"confirmation_expired", console_url:web, ...failure("This connection request expired. Keep the current connection. Ask for a fresh message from " +
          (web || "the original console") + ".") };
      }
      let me;
      if (expected.action === "inspect" && data?.key_reused && request.matches(data)) {
        return { ok: true, data: request.membershipResult(data),
          message: "EverOS: already a member. No application or connection change." };
      }
      if (data?.key_reused && request.matches(data) && await claims.verify({ target: server, data:request.connectionRequest ? {...data, kind:"device"} : data,
        projectClaim:Boolean(data.project_id), key: config.key, fetchImpl, signal, onVerified: value => { me = value; } })) {
        if (request.connectionRequest && data.project_id && expected.action === "join") {
          await withJoinLock(config.globalFile ?? config.clientConfig, signal, () => {
            if (current()) rememberCompletion(config, { ...data, server, origin:expected.origin, connectionRequest:true });
          });
          if (!current()) return failure(paused);
        }
        const { message } = await afterJoin({ ...config, fetchImpl }, signal, me, { reused: true, zh: useChinese(config, env) });
        return { ok: true, data: request.membershipResult(data, me), message };
      }
      if (!differentTarget) return failure(paused);
    } catch { return failure("Cannot verify this invitation. " + paused); }
  }
  if (expected.action === "inspect") return failure("Sign in on the original invitation page to inspect the target. No application was submitted.");
  if (expected.action === "join_only") {
    if (request.signIn) return failure("Use the original invitation to join on the web.");
    return { ok: true, pending: true, data: { status: "web_only" },
      reviewUrl: request.invite(),
      message: "Join on the original invitation page. This assistant will not be connected." };
  }
  // Publish the worker exactly once after the unlocked identity check.
  return withJoinLock(config.globalFile ?? config.clientConfig, signal, () => {
    if (!current() || findApplication(config, server, code)) return failure(paused);
    return presentPairing(request, code, config, env, expected, auth);
  });
}
