import { serviceFor } from "#everos/identity";
import { loadConfig } from "#everos/configuration";
import { grantTarget } from "#everos/invitation";
import { redeemInvite } from "./redeem-invite.js";

// Re-check the original recipient before any private confirmation is shown.
export function verifyReviewOwner(cfg, current, { baseline, member, profiles, switching, target }) {
  if (current !== baseline || cfg.profileError || (!profiles && cfg.needsApproval)) throw Error();
  if (!profiles && Boolean(cfg.key) !== Boolean(member)) throw Error();
  if (member && (switching || target !== cfg.url || !member.id || !serviceFor(cfg, target).canReuseSubject(member.id) ||
      (cfg.subject && cfg.subject !== member.id))) throw Error();
}

// The host supplies a private decision. Only the application may combine
// a one-use device grant with a separate project invitation.
export async function submitReview({ active, target, code, original, project }, choice) {
  if (!active() || (project && choice.device_code)) return "failed";
  let config = original;
  if (choice.device_code) {
    // An already signed-in browser approved this assistant. Exchange the
    // one-use grant only with that exact service, never the browser key.
    if (grantTarget(choice.device_code) !== target) return "failed";
    const device = await redeemInvite({ rawCode: choice.device_code, url: target, config: original,
      decision: { outside_projects: choice.outside_projects === true } });
    if (!device.ok || device.data?.kind !== "device") return "failed";
    if (!choice.apply_invitation) return "joined";
    config = loadConfig(process.env, { independent: false });
    if (!config.key || config.url !== target || config.subject !== device.data.subject_id) return "failed";
  }
  const result = await redeemInvite({ rawCode: code, url: target, config, decision: choice,
    ...(project && { review: true, expectedMembership: project }) });
  return result.ok ? result.data?.status ?? "joined" : "failed";
}
