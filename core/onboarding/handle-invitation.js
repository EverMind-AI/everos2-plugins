import { joinFeedback } from "./onboarding-feedback.js";
import { useChinese } from "../connection/connection-summary.js";
import { loadConfig } from "#everos/configuration";
import { joinParameters } from "./onboarding-tools.js";
import { redeemInvite } from "./redeem-invite.js";
import { joinOutcome } from "./onboarding-outcome.js";
import { sessionOrigin } from "./pending-join.js";

// Never spread model arguments into the trusted side of the boundary.
// Only the host supplies a chooser, session, working directory and hook facts.
export async function handleInvitation(args, {
  config, cwd, env = process.env, sessionId, signal, switchPrompt, hookGuide,
}) {
  const request = joinParameters(args);
  const current = config ?? loadConfig(env, { readOnly: true });
  const result = await redeemInvite({ ...request, config: current, cwd, env, signal, origin: sessionOrigin(sessionId),
    switchPrompt: switchPrompt ?? (() => "browser") });
  if (request.action === "join" && result.ok && result.data?.status === "joined" && hookGuide) {
    // An optional host check must never turn a completed join into a retry.
    try {
      const guide = await hookGuide(current);
      if (guide) {
        result.message += "\n" + guide;
        if (args.view) result.restriction = guide;
      }
    } catch { /* No host evidence. Membership is still verified. */ }
  }
  const zh = useChinese(current, env, args.language);
  const answer = await joinOutcome(result, { sessionId, cwd, env, browser: args.browser, action: request.action, view: args.view, zh });
  if (args.view === "onboarding") answer.message = joinFeedback(answer, args, zh);
  return answer;
}
