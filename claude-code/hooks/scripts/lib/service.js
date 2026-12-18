// Deployment policy belongs here. Only a locally configured endpoint can
// receive browser claims. An invitation cannot grant that capability.
import { normalizeUrl, readJsonObject, isLoopback } from "./config.js";
import { sameIdentity } from "./connection-policy.js";

const PRODUCTION_GATEWAY = "https://evermemos-gateway-v2.aws.evermind.ai";
const PRODUCTION_WEB = "https://everos.evermind.ai/everos2";

function endpoint(value) {
  if (typeof value !== "string" || /[?#@\s]/.test(value)) return null;
  const url = normalizeUrl(value);
  if (!url || (!url.startsWith("https://") && !isLoopback(url))) return null;
  return url;
}

// These are local settings only. An invite, project file or MCP argument
// cannot select a different Cloud deployment or set the login link.
export function cloudSettings(config, env = process.env) {
  const prefs = readJsonObject(config.pluginConfig);
  const gateway = endpoint(env.EVEROS_CLOUD_URL?.trim() || prefs.cloud_url || PRODUCTION_GATEWAY);
  const web = endpoint(env.EVEROS_CLOUD_WEB_URL?.trim() || prefs.cloud_web_url ||
    (gateway === PRODUCTION_GATEWAY ? PRODUCTION_WEB : null));
  return { gateway, web };
}

// Only locally configured Cloud origins can start browser pairing. Old code-only
// and self-hosted invitations continue down the original redemption path.
export function cloudInvite(raw, config, env) {
  const { web, gateway } = cloudSettings(config, env);
  const text = String(raw ?? "").trim();
  if (text === "cloud" || text === "connect") return "cloud";
  if (/^[a-z2-7]{26}$/i.test(text)) {
    // Preserve a legacy hexadecimal secret on a configured OSS connection.
    if (/^[a-f2-7]+$/i.test(text) && config.url && normalizeUrl(config.url) !== gateway) return null;
    return gateway && web ? text.toUpperCase() : false;
  }
  const urls = text.match(/https?:\/\/[^\s<>"']+\/join\/[^\s<>"']+/gi) ?? [];
  if (!urls.length) return null;
  if (urls.length !== 1 || !web) return false;
  const link = new URL(urls[0].replace(/[),。，。]+$/, ""));
  if (link.origin !== new URL(web).origin || link.username || link.password || link.hash || link.search) return false;
  const code = /^\/join\/([a-z2-7]{26}|evr-inv-[a-z2-7]+)$/i.exec(link.pathname)?.[1];
  return !code ? false : code.length === 26 ? code.toUpperCase() : code.toLowerCase();
}

export function redemptionRoute(target, gateway, device) {
  if (!gateway || (target === PRODUCTION_GATEWAY && gateway !== target)) return null;
  if (target === gateway) return device ? "connect/redeem" : "invites/redeem";
  return "collab/invites/redeem";
}

// A pending OSS invite issues a disabled key. Its /me will return 403 until
// approval. Cloud project invitations never issue or replace credentials.
export async function verifyConnection({ target, data, device, cloud, key, fetchImpl, signal, onVerified }) {
  if (!key || !data.subject_id || (cloud && !data.space_id)) return false;
  if (device && (data.kind !== "device" || data.status !== "joined" || data.project_id)) return false;
  if (cloud && !device && (!data.project_id || !data.key_reused || data.key || data.kind === "device")) return false;
  try {
    const response = await fetchImpl(`${target}/api/v3/me`, {
      headers: { authorization: `Bearer ${key}` }, redirect: "error", signal,
    });
    if (!response.ok) return false;
    const me = (await response.json())?.data;
    const space = response.headers?.get?.("x-everos-space-id");
    if (!sameIdentity({ subject: data.subject_id, spaceId: data.space_id }, { ...me, space_id: space })) return false;
    onVerified?.({ ...me, space_id: space });
    return true;
  } catch {
    return false;
  }
}

export function serviceFor(config, target, env = process.env) {
  const { gateway, web } = cloudSettings(config, env);
  const paired = Boolean(gateway && target === gateway);
  return {
    browserLogin: paired,
    web: paired ? web : null,
    acceptsForm: !paired,
    requiresProof: (device, data) => paired || device || data.kind === "device" || Boolean(data.space_id),
    bindCode: (invitation, payload, code) => invitation || (paired && payload?.k === "project" ? code : null),
    route: device => redemptionRoute(target, gateway, device),
    requiresPairing: device => paired && !device,
    validateReply: (data, sentAuth) => !paired || !sentAuth || data.key_reused,
    verify: (data, device, key, fetchImpl, signal, onVerified) => verifyConnection({
      target, data, device: device || (!paired && data.kind === "device"),
      cloud: paired || Boolean(data.space_id), key, fetchImpl, signal, onVerified,
    }),
  };
}

export function visibleIdentity(origin, me) {
  return { server: origin, subject_id: me.subject.id, ...(me.space_id && { space_id: me.space_id }) };
}

// The claim endpoints also use target_mismatch for a revoked key. Only a
// confirmed 401 from /me permits retrying without the previous credential.
export async function credentialStatus(config, target, fetchImpl, signal, onVerified) {
  if (!config.key || normalizeUrl(config.url) !== target) return "missing";
  try {
    const res = await fetchImpl(target + "/api/v3/me", {
      headers: { authorization: "Bearer " + config.key }, redirect: "error", signal,
    });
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
    return "EverOS: do not paste a permanent key. Open Agent tools in EverOS and create a one-time personal connection code. Revoke any exposed key.";
  }
  const tokens = [...(text.match(/evr-inv-[a-z2-7]+/gi) ?? []),
    ...(text.match(/(?<![A-Za-z0-9_-])(?:[A-Z2-7]{26}|(?=[a-z]{0,25}[2-7])[a-z2-7]{26})(?![A-Za-z0-9_-])/g) ?? [])];
  if (new Set(tokens.map(token => token.toLowerCase())).size > 1) {
    return "EverOS: more than one code found. Paste only the latest invitation or personal connection code.";
  }
}

export const keyLimit = "Key limit reached. Ask to open saved connections, or remove an unused key in EverOS and try again.";
export const ownerHint = "A management key cannot identify you. Sign in to EverOS and use Agent tools to create a personal connection code.";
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
  return { canPair: true, hint: "Without an invitation, call everos_join with code connect to start sign-in. Show only the private link returned by the tool and the matching code to the user. The configured web entry is " + web + "." };
}

export function resolveAccess(rawCode, config, url, env, { decodeInvitePayload, decodeInviteEngine, extractInviteCode }) {
  const problem = inputProblem(rawCode);
  if (problem) return { ok: false, message: problem };
  let invitation;
  try { invitation = cloudInvite(rawCode, config, env); } catch { invitation = false; }
  if (invitation === false || (invitation && url && normalizeUrl(url) !== cloudSettings(config, env).gateway)) {
    return { ok: false, message: "EverOS: use the original invitation for the configured EverOS service. No credentials were sent." };
  }
  if (invitation === "cloud" || invitation?.length === 26) {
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
  return /^(?:cloud|connect|connections|[a-z2-7]{26})$/i.test(String(raw || "").trim()) || /\/join\//.test(raw);
}
