// One entry for host tools, private grants, CLI and resumed browser choices.
// First decide the target and identity. Only the verified application may
// submit a code, under the cross-process lock for this configuration.
import { JoinBlockedError, joinTransaction } from "./join-transaction.js";
import { overrides } from "#everos/configuration";
import { resolveInvitation } from "#everos/invitation";
import { label, connectionEntry, credentialStatus, ownerHint, envHint } from "#everos/identity";
import { startPairing } from "./start-pairing.js";
import { afterJoin, useChinese } from "../connection/connection-summary.js";
import { connectionDecision } from "../connection/connection-policy.js";
import { onboarding } from "../connection/connect.js";
import { findApplication } from "./pending-join.js";
import { reviewInvitation } from "./review-invitation.js";
import { redeemCode, existingRequest } from "./complete-invitation.js";

const JOIN_TIMEOUT_MS = 15_000;

function blockedJoin(reason, submitted = false) {
  const why = reason === "changed" ? "Your connection or the selected target changed." :
    reason === "preview_required" ? "Review the invitation first." : "The connection request is no longer valid.";
  const next = submitted
    ? "The request was already sent. Your current connection was kept. Check the original request. Do not resubmit."
    : "Nothing was submitted. Check your current connection before trying again.";
  return { ok: false, message: `EverOS: ${why} ${next}` };
}

export async function redeemInvite({
  rawCode,
  url = null,
  name = null,
  email = null,
  force = false,
  review = false,
  switchPrompt,
  action: intent = "join",
  expectedProject,
  expectedTarget,
  expectedMembership,
  origin,
  decision,
  config,
  cwd = process.cwd(),
  env = process.env,
  fetchImpl,
  signal = AbortSignal.timeout(JOIN_TIMEOUT_MS),
  activation,
}) {
  if (!["join", "join_only", "inspect"].includes(intent) || (expectedProject != null && !label(expectedProject)) ||
      (expectedTarget != null && !label(expectedTarget))) return { ok: false, message: "EverOS: check the action and target." };
  const expected = { action: intent, expectedProject, expectedTarget, membership: expectedMembership, origin };
  const inspect = intent === "inspect";
  if (config.profileError || (config.needsApproval && !switchPrompt)) return { ok: false, message: onboarding(config, env) };
  if (review && intent === "join" && rawCode === "connections") {
    const { chooseSaved } = await import("../connection/profile-menu.js");
    return chooseSaved(config, env, switchPrompt);
  }
  if (rawCode === "connect" && !config.url && !url) {
    return { ok: false, data: { status: "choose_target" }, message: connectionEntry(config, env).hint };
  }
  let access;
  try { access = resolveInvitation(rawCode, config, url, env); }
  catch { return { ok: false, message: "EverOS: malformed invitation. Nothing was submitted." }; }
  if (access.ok === false) return access;
  if (expectedMembership && (!review || intent !== "join" || !config.key || force || access.device ||
      access.pair || config.url !== access.targetUrl || !access.service?.supportsMemberReview)) {
    return { ok: false, message: "EverOS: the original invitation could not be verified. Nothing was submitted." };
  }
  if (intent !== "join" && (access.device || access.signIn || !review)) {
    return { ok: false, message: "EverOS: supply an original invitation to inspect or join without connecting." };
  }
  if (config.envKey && !inspect) return { ok: false, message: envHint };
  if (inspect || (intent === "join_only" && config.url && config.url !== access.targetUrl)) {
    // No lock, credential mutation, browser login or cross-service forwarding.
    const local = config.url === access.targetUrl ? config : { ...config, key: null, url: null };
    if (access.pair) {
      if (expectedProject) return { ok: false, message: "Inspect the original invitation on the signed-in website. No request was submitted." };
      return startPairing(access.pair, local, env, fetchImpl, signal, expected, access.targetUrl);
    }
    try { return await reviewInvitation({ config: local, access, expected, env, fetchImpl, signal }); }
    catch (error) {
      if (error instanceof JoinBlockedError) return blockedJoin(error.reason, error.submitted);
      return { ok: false, message: "EverOS: could not preview the invitation. Nothing was submitted." };
    }
  }
  if (review && access.service?.requiresPairing(access.device) && !access.invitation) {
    return { ok: false, message: "EverOS: use the original invitation link to review this request." };
  }
  // An explicit host interaction is required before using an invitation for
  // a different service. Never carry the old credentials to the new one.
  const fixed = overrides(env);
  const interactive = review && switchPrompt && !config.independent && !force &&
    !fixed.address && !fixed.profile && !fixed.file;
  const next = access.targetUrl;
  const facts = {
    saved: force ? null : config.url, target: next, hasKey: Boolean(config.key),
    pending: config.needsApproval, canChoose: Boolean(interactive),
    invitation: !access.reuseSelected,
    browserPair: Boolean(access.pair),
    requiresReview: review && !access.device && !force,
  };
  const transaction = joinTransaction(config, env, signal, facts);
  let step = connectionDecision(facts), me, credential;
  if (step.next === "verify") {
    credential = await credentialStatus(config, next, fetchImpl, signal, value => { me = value; });
    facts.credential = credential;
    step = connectionDecision({ ...facts, current: transaction.current() });
  }
  if (step.action === "REUSE") {
    const { message } = await afterJoin({ ...config, fetchImpl }, signal, me, { reused: true, zh: useChinese(config, env) });
    return { ok: true, data: { status: "joined", subject_id: me.subject.id, space_id: me.space_id, key_reused: true }, message };
  }
  const choose = async () => {
    const { chooseConnection } = await import("../connection/switch-connection.js");
    return chooseConnection({ config, target: next, rawCode, env, switchPrompt, expected, name });
  };
  if (step.next === "choose") return choose();
  if (step.next === "blocked") {
    if (step.reason === "changed") return blockedJoin(step.reason);
    if (config.needsApproval) return { ok: false, message: onboarding(config, env) };
    if (!credential) return { ok: false, message: `EverOS: this request is for a different service. Your saved connection to ${config.url} is unchanged. Check any local connection overrides before asking your assistant to switch.` };
    return { ok: false, reason: credential, message: credential === "management" ? ownerHint :
      credential === "pending_approval" ? "Waiting for administrator approval." : "Check your service address and VPN. The saved connection was kept." };
  }
  if (step.next === "pair") {
    if (access.address && !access.canSignIn) {
      return { ok: false, data: { status: "identity_required", server: next },
        message: useChinese(config, env) ? "请在目标 EverOS 的「设置 → 助手连接」里生成一次性个人接入码，并通过私密入口交给当前助手。已有身份可直接沿用，无需重新加入。" :
          "Use Settings → Assistant connections on the selected EverOS service to issue a personal one-time code for private input. You do not need another invitation." };
    }
    if (!access.address && access.signIn && access.reuseSelected && !connectionEntry(config, env).canPair) {
      return { ok: false, message: connectionEntry(config, env).hint };
    }
    if (expectedProject && access.membershipOnly) return { ok: false, message: "A workspace invitation cannot grant project access." };
    return startPairing(access.pair, config, env, fetchImpl, signal, expected, access.targetUrl);
  }
  const { service, targetUrl, device, code, invitation } = access;
  const redeem = async () => {
    if (!transaction.current()) return blockedJoin("changed");
    let preview, supportsApplication;
    if (!device) {
      const previous = findApplication(config, targetUrl, code);
      if (previous) return existingRequest(previous);
    }
    if (step.next === "review") {
      const result = await reviewInvitation({ config, access, expected, name, env, fetchImpl, signal, transaction });
      if (!result.proceed) return result;
      ({ preview, decision, supportsApplication } = result);
    }
    const final = connectionDecision({ ...facts, credential, reviewed: Boolean(preview),
      current: transaction.current() });
    if (final.action !== "COMMIT" || final.target !== targetUrl) {
      return blockedJoin(final.target !== targetUrl ? "changed" : final.reason);
    }
    return transaction.once(code, () => redeemCode({ transaction, targetUrl, origin, activation, decision, service, device, code, invitation, config, env,
      force, name, email, cwd, fetchImpl, signal, preview, supportsApplication }));
  };

  try {
    const result = await redeem();
    // Never hold the write lock while waiting for the person.
    if (interactive && result.switchRequired) return choose();
    return result;
  } catch (error) {
    if (error instanceof JoinBlockedError) return blockedJoin(error.reason, error.submitted);
    return { ok: false, message: "EverOS: could not finish connecting. Ask your assistant to check the connection before retrying." };
  }
}
