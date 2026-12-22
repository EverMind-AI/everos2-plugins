import { sendHttp } from "#everos/http";
import { includesCredential } from "./input-format.js";

export async function savedIdentity(target, key, fetchImpl, signal) {
  try {
    const response = await sendHttp(target + "/api/v3/me", {
      headers: { authorization: "Bearer " + key }, redirect: "error", signal,
    }, fetchImpl);
    const body = await response.json().catch(() => null);
    if (response.status === 401) return { failure: "rejected" };
    if (response.status === 403 && body?.error?.code === "pending_approval") return { failure: "pending_approval" };
    if (response.ok && body?.data?.management) return { failure: "management" };
    if (response.ok) return { subject: body?.data?.subject?.id };
  } catch { /* An unavailable identity check cannot authorize a switch. */ }
  return {};
}

// One call, no redirects or fallback. Only the caller may authorize a retry.
export async function exchangeInvitation({ target, service, code, device, profile, preview, supportsApplication,
  proofHash, deviceName, key, protect, fetchImpl, signal }) {
  const body = { code, ...profile };
  if (service.acceptsForm || device) body.device_name = deviceName;
  if (proofHash) body.proof_hash = proofHash;
  Object.assign(body, service.projectConstraints(preview, supportsApplication));
  const headers = { "content-type": "application/json" };
  if (key) headers.authorization = "Bearer " + key;
  const response = await sendHttp(target + "/api/v3/" + service.route(device), {
    method: "POST", headers, body: JSON.stringify(body), redirect: "manual", signal,
  }, fetchImpl);
  const { status } = response;
  if (status >= 300 && status < 400) {
    return { problem: "redirect", reason: "EverOS: refused redirect (HTTP " + status + ") from " + target + "; use the engine's direct URL." };
  }
  const payload = await response.json().catch(() => null);
  if (response.ok) return { data: payload?.data && typeof payload.data === "object" ? payload.data : null };
  const reason = payload?.error?.message;
  const reasonCode = payload?.error?.code ?? payload?.code;
  let problem = "refused";
  if (status === 401) problem = "rejected";
  else if (status === 403 && reason === "this connect code belongs to another person") problem = "other_person";
  else if (status === 403 && /^invalid, used, revoked or expired/.test(reason ?? "")) problem = "unavailable";
  else if (status === 403 && payload?.error?.code === "pending_approval") problem = "pending";
  const safe = typeof reason === "string" && !includesCredential(reason) && !reason.includes(code) &&
    !(protect && reason.includes(protect)) ? reason : "HTTP " + status;
  return { problem, reasonCode, code: payload?.error?.code, definitive: status >= 400 && status < 500 && status !== 408,
    reason: "EverOS: invite refused by " + target + ": " + safe + "." };
}
