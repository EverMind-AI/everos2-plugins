import { loadConfig } from "#everos/configuration";
import { joinParameters } from "./onboarding-tools.js";
import { redeemInvite } from "./redeem-invite.js";
import { joinOutcome } from "./onboarding-outcome.js";

// Never spread model arguments into the trusted side of the boundary.
// Only the host supplies a chooser, session, working directory and hook facts.
export async function handleInvitation(args, {
  config, cwd, env = process.env, sessionId, signal, switchPrompt, hookGuide,
}) {
  const request = joinParameters(args);
  const current = config ?? loadConfig(env, { readOnly: true });
  const result = await redeemInvite({ ...request, config: current, cwd, env, signal,
    switchPrompt: switchPrompt ?? (() => "browser") });
  if (result.ok && result.data?.status === "joined" && hookGuide) {
    const guide = await hookGuide(current);
    if (guide) result.message += "\n" + guide;
  }
  return joinOutcome(result, { sessionId, env, action: request.action });
}
