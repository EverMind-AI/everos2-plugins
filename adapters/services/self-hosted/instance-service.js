import { openHostedReview, preview } from "./review-api.js";
import { createClient, deadline } from "../everos.js";
import { COMMAND_DEADLINE_MS } from "../../../ports/constants.js";

function browserChallenge(server, assistant) {
  return {
    url: server + "/#web-login/" + assistant,
    approve: (config, code) => createClient(config).approveWebLogin(code, deadline(COMMAND_DEADLINE_MS)),
  };
}

export function instance() {
  return {
    id: "instance", browserChallenge, review: { openHostedReview, preview }, legacyPaired: false, receiptScope: "instance", invitationPrefix: "collab/invites",
    bootstrapSubject: "default", acceptsForm: true, checkExisting: true, listApplications: true, legacyStatus: true,
    // Older signed gateway replies may reach this route with a space id.
    requireReuseForScopedReply: true,
  };
}
