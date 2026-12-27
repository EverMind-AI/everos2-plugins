import { sendHttp } from "#everos/http";
// Deployment policy belongs here. Only a locally configured endpoint can
// receive browser claims. An invitation cannot grant that capability.
import { normalizeUrl } from "#everos/configuration";
import { includesCredential } from "./invitations/input-format.js";
import { sameIdentity } from "../../core/connection/connection-policy.js";

import { signInAction, signInCommand } from "./invitations/input-format.js";
import { instanceClaims } from "./self-hosted/instance-claim.js";
import { deploymentFor } from "./registry.js";
import { invitationProtocol } from "./invitations/invite-protocol.js";
export { verifyConnection, projectAccess, label, matchesTarget, invitationPage } from "./invitations/identity.js";
import { cloudSettings, cloudInvite, redemptionRoute, connectionLink } from "./cloud/endpoints.js";
export { cloudSettings, cloudSettings as loginEndpoints, cloudInvite, redemptionRoute };

export function serviceFor(config, target, env = process.env) {
  const deployment = deploymentFor(config, target, env);
  return invitationProtocol(deployment, target);
}

export function accessClaims(config, target, env = process.env, connectionRequest = false) {
  const address = target ?? cloudSettings(config, env).gateway;
  if (address && connectionRequest) {
    const service = deploymentFor(config,address,env);
    if (service.enabled && service.id === "instance") return instanceClaims(address);
  }
  return address && serviceFor(config, address, env).claims;
}

export function identityTarget(address, me) {
  return me.space_id || new URL(address).host;
}

export function visibleIdentity(address, me) {
  const origin = new URL(address).origin;
  return { server: origin, subject_id: me.subject.id, ...(me.space_id && { space_id: me.space_id }) };
}

// The claim endpoints also use target_mismatch for a revoked key. Only a
// confirmed 401 from /me permits retrying without the previous credential.
export async function credentialStatus(config, target, fetchImpl, signal, onVerified) {
  if (!config.key || normalizeUrl(config.url) !== target) return "missing";
  try {
    const res = await sendHttp(target + "/api/v3/me", {
      headers: { authorization: "Bearer " + config.key }, redirect: "error", signal,
    }, fetchImpl);
    if (res.status === 401) return "rejected";
    const result = await res.json();
    if (res.status === 403 && result?.error?.code === "pending_approval") return "pending_approval";
    if (res.ok && result?.data?.management) return "management";
    const space = res.headers?.get?.("x-everos-space-id");
    if (res.ok && sameIdentity(config, { ...result.data, space_id: space })) {
      onVerified?.({ ...result.data, space_id: space });
      return "verified";
    }
  } catch { /* A network failure never authorizes a replacement. */ }
  return "unverified";
}

export function inputProblem(raw) {
  const text = String(raw ?? "");
  if (/evk_[a-z0-9_-]{8,}|evr-key-[a-z0-9_-]{24,}/i.test(text)) {
    return "EverOS: do not paste a permanent key. Open Settings → Assistant connections in EverOS and create a one-time personal connection code. Revoke any exposed key.";
  }
  const tokens = [...(text.match(/evr-inv-[a-z2-7]+/gi) ?? []),
    ...(text.match(/(?<![A-Za-z0-9_-])(?:[A-Z2-7]{26}|(?=[a-z]{0,25}[2-7])[a-z2-7]{26})(?![A-Za-z0-9_-])/g) ?? [])];
  if (new Set(tokens.map(token => token.toLowerCase())).size > 1) {
    return "EverOS: more than one code found. Paste only the latest invitation or personal connection code.";
  }
}

export const keyLimit = "Key limit reached. Ask to open saved connections, or remove an unused key in EverOS and try again.";
export const ownerHint = "A management key cannot identify you. Sign in to EverOS and use Settings → Assistant connections to create a personal connection code.";
export const envHint = "EVEROS_KEY overrides saved connections. Unset it before joining or switching. No credentials were changed.";

// The generic "connect" intent must stay on the selected service. Only a
// user-provided invitation or an explicit service change may pick a new one.
export function connectionEntry(config, env = process.env) {
  const { gateway, web } = cloudSettings(config, env);
  if (config.url && config.url !== gateway) {
    return { canPair: false, hint: "Use the invitation or one-time personal connection code from the selected EverOS service. Do not start a different sign-in or request an API key." };
  }
  if (!gateway || !web) {
    return { canPair: false, hint: "Sign-in is unavailable for the configured service. Check the service address or use a personal connection code." };
  }
  if (!config.url) {
    const zh = config.lang === "zh" || (config.lang !== "en" && /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || ""));
    return { canPair: false, hint: zh
      ? "请选择「登录或注册 EverOS」或「使用已有邀请或服务地址」。"
      : "Offer “Sign in or register for EverOS” or “Use an invitation or service address”. Wait for the person's choice." };
  }
  return { canPair: true, hint: "Use everos_join with code connect for the selected service. The configured web entry is " + web + "." };
}

export function resolveAccess(rawCode, config, url, env, { decodeInvitePayload, decodeInviteEngine, extractInviteCode }) {
  const problem = inputProblem(rawCode);
  if (problem) return { ok: false, message: problem };
  const text = typeof rawCode === "string" ? rawCode.trim() : "";
  const routeLink = connectionLink(text, config, env);
  if (routeLink === false || (routeLink && ((url && normalizeUrl(url) !== routeLink.targetUrl) ||
      (env.EVEROS_URL?.trim() && normalizeUrl(env.EVEROS_URL) !== routeLink.targetUrl)))) {
    return { ok:false, message:"The connection link could not be verified. Copy a fresh link from EverOS." };
  }
  if (routeLink?.selfHosted && serviceFor(config,routeLink.targetUrl,env).browserLogin) {
    return {ok:false, message:"This link does not match the selected EverOS site."};
  }
  if (routeLink?.pair) return routeLink;
  if (routeLink?.selfHosted) {
    const {code, targetUrl} = routeLink;
    const payload = decodeInvitePayload(code);
    if (decodeInviteEngine(code) !== targetUrl || !["project",undefined].includes(payload?.k)) {
      return {ok:false, message:"This link does not match the selected EverOS site."};
    }
    return resolveAccess(code, config, targetUrl, env, { decodeInvitePayload, decodeInviteEngine, extractInviteCode });
  }
  const address = text === "connect" && url ? url :
    /^(?:https?:\/\/[^\s?#@]+|(?:localhost|[a-z0-9.-]+):[0-9]+(?:\/[^\s?#@]*)?)$/i.test(text) && !/\/join\//i.test(text) ? text : null;
  if (address && !extractInviteCode(text)) {
    const { gateway, web } = cloudSettings(config, env);
    const targetUrl = normalizeUrl(address) === web ? gateway : normalizeUrl(address);
    if (!targetUrl || (url && normalizeUrl(url) !== targetUrl) || (env.EVEROS_URL?.trim() && normalizeUrl(env.EVEROS_URL) !== targetUrl)) {
      return { ok: false, message: "Check your EverOS service address. No credentials were sent." };
    }
    return { pair: signInCommand, address: true, reuseSelected: true, targetUrl, service: serviceFor(config, targetUrl, env) };
  }
  let invitation;
  try { invitation = cloudInvite(rawCode, config, env); } catch { invitation = false; }
  if (invitation === false || (invitation && url && normalizeUrl(url) !== cloudSettings(config, env).gateway)) {
    return { ok: false, message: "EverOS: use the original invitation for the configured EverOS service. No credentials were sent." };
  }
  if (invitation === signInCommand || invitation?.length === 26) {
    // Generic sign-in first checks the selected service. A dedicated sign-in
    // or an invitation always targets its configured service instead.
    const reuseSelected = String(rawCode).trim() === "connect";
    const targetUrl = reuseSelected && config.url ? config.url : cloudSettings(config, env).gateway;
    return { pair: invitation, targetUrl, reuseSelected };
  }
  const code = invitation || extractInviteCode(rawCode);
  if (!code) {
    return {
      ok: false,
      message: "EverOS: no invite code (evr-inv-...) found. Paste the invite code or the full invitation message.",
    };
  }
  const source = decodeInvitePayload(code);
  const embedded = decodeInviteEngine(code);
  if (invitation && (source?.k !== "project" || !embedded || embedded !== cloudSettings(config, env).gateway)) {
    return { ok: false, message: "EverOS: the project invitation does not match the configured EverOS service." };
  }
  const links = String(rawCode).match(/https?:\/\/[^\s<>"']+#invite=evr-inv-[a-z2-7]+/gi) ?? [];
  for (const link of links) {
    const target = new URL(link);
    if (!embedded || target.username || target.password || target.search ||
        normalizeUrl(target.href) !== embedded || target.hash.slice(8).toLowerCase() !== code) {
      return { ok: false, message: "EverOS: the invitation and service addresses do not match. Nothing was submitted." };
    }
  }
  const explicit = normalizeUrl(url);
  const targetUrl = explicit ?? embedded ?? normalizeUrl(config.url);
  if ((url && !explicit) || (source?.u && !embedded) || (embedded && explicit && embedded !== explicit) ||
      (env.EVEROS_URL?.trim() && normalizeUrl(env.EVEROS_URL) !== targetUrl) ||
      (env.EVEROS_KEY?.trim() && normalizeUrl(config.url) !== targetUrl)) {
    return { ok: false, message: "EverOS: service addresses do not match. Existing credentials were kept." };
  }
  if (!targetUrl) {
    return {
      ok: false,
      message: "EverOS: this invitation is missing the EverOS service address. Ask the sender for the complete invitation.",
    };
  }
  const device = source?.k === "device";
  const service = serviceFor(config, targetUrl, env);
  const route = service.route(device);
  if (!route) return { ok: false, message: "EverOS: check your EverOS address before connecting." };
  return { service, code, targetUrl, source, device, route, invitation: service.bindCode(invitation, source, code) };
}

// A browser invitation must never be enriched with a local Git identity.
export function usesBrowserIdentity(raw) {
  const text = String(raw || "").trim();
  return text.includes("/connect#v1.") || [signInAction, signInCommand].includes(text.toLowerCase()) || /^(?:connect|connections|[a-z2-7]{26})$/i.test(text) || /\/join\//.test(text);
}

export function connectorHint(web) {
  return web
    ? "Open " + web + " in your browser. Select the project, Sources, then the connector to authorize it."
    : "Open this project's connector settings in EverOS to authorize it.";
}
