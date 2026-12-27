import { createHash } from "node:crypto";
import { sendHttp } from "#everos/http";
import { verifyConnection } from "../invitations/identity.js";
import { decodeInvitePayload } from "../invitations/input-format.js";
import { normalizeUrl } from "#everos/configuration";

const valid = code => typeof code === "string" && /^[a-f0-9]{32}$/.test(code);

async function post(target, path, body, key, signal, fetchImpl) {
  const headers = {"content-type":"application/json"};
  if (key) headers.authorization = "Bearer " + key;
  const response = await sendHttp(target + "/api/v3/" + path, {
    method:"POST", headers, body:JSON.stringify(body), signal, redirect:"error",
  }, fetchImpl);
  if (response.status === 429 || response.status >= 500) return {failure:"unverified"};
  if (!response.ok) return {failure:"needs_confirmation"};
  const {data} = await response.json();
  return {data};
}

// The public link holds only a request reference. Keep the device grant inside
// this adapter. It must never appear in a receipt, tool result or browser URL.
export function instanceClaims(target) {
  return {
    request(code) {
      return {
        target, available:valid(code), signIn:false, connectionRequest:true, membershipOnly:false, project:false,
        matches:() => false, membership:async () => ({differentTarget:true}),
        url:(_, challenge) => target + "/connect#approve=" + code + "." + challenge,
        invite:() => null,
      };
    },
    async receive(row, key, assistant, device, signal, fetchImpl) {
      const id = row.connectionRef;
      if (row.server !== target || !valid(id) || createHash("sha256").update(id).digest("hex") !== row.context) {
        return {failure:"needs_confirmation"};
      }
      const result = await post(target, "connections/claim",
        {request_id:id, verifier:row.verifier}, null, signal, fetchImpl);
      if (result.failure) return result;
      if (result.data?.status === "waiting") return {data:{status:"awaiting_confirmation"}};
      if (result.data?.status === "cancelled") return {failure:"rejected"};
      const code = result.data?.device_code;
      const grant = decodeInvitePayload(code);
      if (result.data?.status !== "confirmed" || !/^evr-inv-[a-z2-7]+$/.test(code) ||
          grant?.k !== "device" || !grant.s || normalizeUrl(grant.u) !== target) return {failure:"needs_confirmation"};
      const reply = await post(target, "collab/invites/redeem", {code,device_name:device}, key, signal, fetchImpl);
      if (!reply.data || reply.data.kind !== "device" || reply.data.status !== "joined" ||
          Boolean(reply.data.key_reused) !== Boolean(key)) return {failure:"needs_confirmation"};
      return {data:{...reply.data,connection_request_id:id}};
    },
    status(data) {
      if (data.status === "awaiting_confirmation") return data.status;
      return data.status === "joined" && data.kind === "device" && data.subject_id ? "joined" : "needs_confirmation";
    },
    verify:options => verifyConnection({...options, target, device:true, projectClaim:Boolean(options.data.project_id)}),
  };
}
