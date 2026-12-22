import { loadConfig, normalizeUrl } from "#everos/configuration";
import { includesCredential } from "#everos/credentials";
import { pairingStatus, reviewMarker } from "#everos/authorization";
import { selectTarget, targetUnchanged } from "#everos/target";
import { startReview } from "#everos/review";
import { switchOptions } from "#everos/interaction";

const changed = { ok: false, message: "The connection changed. Your invitation was not used. Check the current connection and try again." };
const busy = { ok: false, message: "A connection request is already open. Finish it or cancel it before trying again." };

export function sameService(config, env, selected, target) {
  return targetUnchanged(config, selected, env, target);
}

export async function connectHere(config, rawCode, env, target, selected, application) {
  if (!config.isCurrent() || !sameService(config, env, selected, target)) return changed;
  // Only the target constraints and display name survive the switch.
  const { redeemInvite } = await import("../onboarding/redeem-invite.js");
  return redeemInvite({ config, rawCode, env, review: true, url: target, ...application });
}

export async function chooseConnection({ config, target, rawCode, env, switchPrompt, expected, name }) {
  const application = { ...expected, name };
  if (!config.url || !target || normalizeUrl(target) !== target ||
      includesCredential(target) || includesCredential(config.url) ||
      typeof rawCode !== "string" || rawCode.length > 16384 || target.length > 2048) {
    return { ok: false, message: "Check the service address and use one original invitation." };
  }
  const independent = loadConfig(env, { assistant: config.assistant, independent: true });
  if (independent.profileError || !config.isCurrent()) return changed;
  if (pairingStatus(config, env)?.connection === "pending") return busy;
  const selected = selectTarget(config, target, env);
  const prompt = switchOptions(config, target, env);
  const answer = await switchPrompt(prompt);
  if (answer === "busy") return busy;
  if (!config.isCurrent() || !independent.isCurrent() || !sameService(config, env, selected, target)) return changed;
  if (answer === "here") return connectHere(independent, rawCode, env, target, selected, application);
  if (answer !== "browser") return { ok: false, message: prompt.zh ? "已取消，原连接不变。" : "Cancelled. Your previous connection is unchanged." };
  return startReview({ code: rawCode, target, switching: { current: config.url, selected, application }, independent: true,
    baseline: reviewMarker(independent).baseline }, env);
}
