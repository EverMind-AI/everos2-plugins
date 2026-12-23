import { claims } from "./claim-api.js";

export function configured({ target, gateway, web }) {
  if (!gateway || target !== gateway) return null;
  return {
    id: "cloud", legacyPaired: true, receiptScope: "space", invitationPrefix: "invites",
    browserLogin: true, web, claims, linkInvites: true, requiresAccount: true,
    deviceRoute: "connect/redeem", verifyDeviceMismatch: true,
    projectOnly: true, bindProject: true, acceptsConfirming: true, expectsReusedKey: true,
  };
}
