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
