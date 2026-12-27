import { createHash } from "node:crypto";
import { signInAction, signInCommand } from "../invitations/input-format.js";
import { normalizeUrl, readJsonObject, isLoopback } from "#everos/configuration";

export const PRODUCTION_GATEWAY = "https://evermemos-gateway-v2.aws.evermind.ai";
export const PRODUCTION_WEB = "https://everos.evermind.ai/everos2";

function endpoint(value) {
  if (typeof value !== "string" || /[?#@\s]/.test(value)) return null;
  const url = normalizeUrl(value);
  if (!url || (!url.startsWith("https://") && !isLoopback(url))) return null;
  return url;
}

// These are local settings only. An invite, project file or MCP argument
// cannot select a different Cloud deployment or set the login link.
export function deploymentSettings(config, env = process.env) {
  const prefs = readJsonObject(config.pluginConfig);
  const configured = env.EVEROS_CLOUD_URL?.trim() || prefs.cloud_url || PRODUCTION_GATEWAY;
  const gateway = endpoint(configured);
  const web = endpoint(env.EVEROS_CLOUD_WEB_URL?.trim() || prefs.cloud_web_url ||
    (gateway === PRODUCTION_GATEWAY ? PRODUCTION_WEB : null));
  // A malformed local gateway setting must not route its own invitations
  // through the fallback protocol. Leave unrelated instances available.
  return { gateway, web, disabledTarget: gateway ? null : normalizeUrl(configured) };
}

export function cloudSettings(config, env = process.env) {
  const { gateway, web } = deploymentSettings(config, env);
  return { gateway, web };
}

// Only locally configured Cloud origins can start browser pairing. Old code-only
// and self-hosted invitations continue down the original redemption path.
export function cloudInvite(raw, config, env) {
  const { web, gateway } = cloudSettings(config, env);
  const text = String(raw ?? "").trim();
  if (text === signInAction || text === signInCommand || text === "connect") return signInCommand;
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
  if (!target || (target === PRODUCTION_GATEWAY && gateway !== target)) return null;
  if (target === gateway) return device ? "connect/redeem" : "invites/redeem";
  return "collab/invites/redeem";
}

// The web app supplies the two private URLs in the fragment. Bind each
// deployment to its exact HTTPS pair, including order and path. Never trust
// a hostname, a suffix or a local receipt alone to select an account.
const production = { gateway: PRODUCTION_GATEWAY, web: PRODUCTION_WEB };
const pins = new Map([
  ["dev", "98af6e74a46db8cd64273949f13d3f1dce9df76d9c80c041da635061873bd695"],
  ["test", "59c3ea40a4164f1830328cff341d1eb9e4e34625221e87f07e0e20c030aaf0e4"],
]);
const verified = new Map([[PRODUCTION_GATEWAY, production]]);

function registerPair(gateway, web, deployment) {
  if (typeof gateway !== "string" || typeof web !== "string" ||
      !gateway.startsWith("https://") || !web.startsWith("https://") ||
      endpoint(gateway) !== gateway || endpoint(web) !== web) return false;
  const digest = createHash("sha256").update(gateway + "\n" + web).digest("hex");
  if (deployment ? pins.get(deployment) !== digest : ![...pins.values()].includes(digest)) return false;
  verified.set(gateway, { gateway, web });
  return true;
}

export function siteForTarget(target, savedWeb) {
  // A fresh process may be resuming a browser confirmation or approval.
  if (savedWeb && !verified.has(target)) registerPair(target, savedWeb);
  return verified.get(target);
}

export function connectionLink(text, config, env) {
  if (!/\/connect#|#v1\./i.test(text)) return null;
  const match = /^(https?:\/\/[^?#\s/@]+(?:\/[A-Za-z0-9_.~-]+)*)\/connect#v1\.(dev|test|prod|local|oss)(?:\.([a-zA-Z0-9_-]{1,1024}))?\.(connect|invite)\.([a-zA-Z0-9_-]{1,8192})$/.exec(text);
  if (!match) return false;
  const [, origin, deployment, encoded, action, code] = match;
  if (pins.has(deployment) !== Boolean(encoded)) return false;
  if (deployment === "oss") {
    if (endpoint(origin) !== origin) return false;
    const url = new URL(origin);
    if (url.origin === new URL(PRODUCTION_WEB).origin ||
        url.hostname.endsWith(".aws.evermind.ai")) return false;
    if (action === "connect") return /^[a-f0-9]{32}$/.test(code) ? {targetUrl:origin,pair:code,selfHosted:true} : false;
    return { targetUrl:origin, code, action, selfHosted:true };
  }
  if (origin !== new URL(PRODUCTION_WEB).origin) return false;
  const valid = action === "connect" ? /^[a-f0-9]{32}$/ : /^(?:[A-Z2-7]{26}|evr-inv-[a-z2-7]{16,})$/;
  if (!valid.test(code)) return false;
  if (encoded) {
    const pair = Buffer.from(encoded, "base64url").toString("utf8");
    if (Buffer.from(pair).toString("base64url") !== encoded) return false;
    const parts = pair.split("\n");
    if (parts.length !== 2 || !registerPair(parts[0], parts[1], deployment)) return false;
    return { targetUrl:parts[0], pair:code };
  }
  const {gateway, web} = deployment === "prod" ? production : cloudSettings(config, env);
  if (!gateway || !web || (deployment === "local" &&
      (!isLoopback(gateway) || new URL(web).origin !== gateway))) return false;
  return {targetUrl:gateway, pair:code};
}
