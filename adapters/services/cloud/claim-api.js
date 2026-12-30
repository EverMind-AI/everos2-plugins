import { sendHttp } from "#everos/http";
import { signInAction, signInCommand } from "../invitations/input-format.js";
import { cloudSettings } from "./endpoints.js";
import { invitationPage, matchesTarget, verifyConnection } from "../invitations/identity.js";

const claimPath = "/console/everos2/assistant-claims";

async function post(gateway, body, key, signal, fetchImpl, path = claimPath) {
  const headers = { "content-type": "application/json" };
  if (key) headers.authorization = "Bearer " + key;
  const res = await sendHttp(gateway + path, {
    method: "POST", headers, redirect: "error", signal, body: JSON.stringify(body),
  }, fetchImpl);
  const payload = await res.json();
  return { status: res.status, error: payload?.error?.code ?? payload?.code, data: res.ok ? payload?.data : null };
}


export function pairingRequest(code, config, expected, env, deployment = cloudSettings(config, env)) {
  const { gateway, web } = deployment;
  const connectionRequest = /^[a-f0-9]{32}$/.test(code);
  const service = { linkInvites: true, web };
  const signIn = code === signInAction || code === signInCommand;
  return {
    target: gateway, available: Boolean(gateway && web), signIn, connectionRequest, membershipOnly: code.length === 26,
    project: code.startsWith("evr-inv-"),
    membershipResult: (data, me) => connectionRequest ? data : me
      ? { status: "joined", kind: "team", key_reused: true, subject_id: me.subject.id, space_id: me.space_id }
      : { status: "joined", space_id: data.space_id },
    matches: data => (!connectionRequest || (data.connection_request_id === code && data.status === "joined")) && matchesTarget(expected, gateway, data, true),
    membership: async (key, signal, fetchImpl) => {
      if (connectionRequest) {
        const response = await post(gateway, {request_id:code}, key, signal, fetchImpl, "/api/v3/connections/resolve");
        return { ...response, expired: response.status === 409 && response.error === "authorization_expired",
          differentTarget: response.status === 409 &&
          ["target_mismatch","authorization_required"].includes(response.error) };
      }
      const response = await post(gateway, { team_code: code }, key, signal, fetchImpl);
      return { ...response, differentTarget: response.error === "target_mismatch" };
    },
    invite: () => invitationPage(service, gateway, code, expected),
    url: (assistant, challenge, connected) => {
      // The signed-in Web page resolves scoped requests from the opaque id.
      // Keep label checks on receipts, but send display hints only on legacy links.
      const page = invitationPage(service, gateway, signIn || connectionRequest ? "assistant" : code,
        connectionRequest ? undefined : expected, assistant + "." + challenge + (connected ? ".connected" : ""));
      return connectionRequest ? page + "&connection_request_id=" + code : page;
    },
  };
}

export async function receiveCredential(row, key, assistant, device, signal, fetchImpl) {
  const body = { verifier: row.verifier, assistant, device_name: device,
    context_hash: row.context, request_id: row.request_id };
  const reply = await post(row.server, body, key, signal, fetchImpl);
  if (reply.status === 429 || reply.status >= 500) return { failure: "unverified" };
  if (reply.status >= 400) {
    if (reply.error === "key_limit" && !row.request_id) return { failure: "key_limit" };
    if (reply.error === "authorization_expired" && row.connectionRequest && !row.request_id) {
      return { failure: "confirmation_expired" };
    }
    if (["key_limit", "target_mismatch", "authorization_expired"].includes(reply.error)) return { failure: "needs_confirmation" };
    return { failure: ["invite_denied", "denied"].includes(reply.error) ? "rejected" : "revoked" };
  }
  return { data: reply.data };
}

export function verifyClaim(options) {
  return verifyConnection({ ...options, device: true, requireSpace: true });
}

// Normalize before any decision about persistence. Resuming a receipt uses the
// same validation as receiving it directly. A browser sign-in alone is not proof.
export function claimStatus(data) {
  if (data.status === "awaiting_confirmation") return "awaiting_confirmation";
  if (["pending_approval", "confirming"].includes(data.status)) return "pending_approval";
  if (["denied", "rejected"].includes(data.status)) return "rejected";
  return data.status === "joined" && data.kind === "device" && data.subject_id && data.space_id
    ? "joined" : "needs_confirmation";
}

export const claims = { request: pairingRequest, receive: receiveCredential, status: claimStatus, verify: verifyClaim };
