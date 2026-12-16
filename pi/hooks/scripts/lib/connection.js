import { isLoopback, normalizeUrl, readJsonObject } from "./config.js";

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

export function onboarding(config, env = process.env) {
  const { web } = cloudSettings(config, env);
  return `Cloud: call everos_join with the complete original team or project link, or with "cloud" to authorize an assistant. Alternatively, sign in at ${web ?? "your configured Cloud console"}, select a Memory Space and generate a connection code for this assistant. ` +
    "Already have a code? Use everos_join or run node hooks/scripts/lib/join.js --stdin locally in the plugin directory. " +
    "Self-hosted OSS: use the desktop app or your server's invite. Never ask for an API key.";
}

export function redemptionRoute(target, gateway, device) {
  if (!gateway || (target === PRODUCTION_GATEWAY && gateway !== target)) return null;
  if (target === gateway) return device ? "connect/redeem" : "invites/redeem";
  return "collab/invites/redeem";
}

// A pending OSS invite issues a disabled key. Its /me will return 403 until
// approval. Cloud project invitations never issue or replace credentials.
export async function verifyConnection({ target, data, device, cloud, key, fetchImpl, signal }) {
  if (!key || !data.subject_id || (cloud && !data.space_id)) return false;
  if (device && (data.kind !== "device" || data.status !== "joined" || data.project_id)) return false;
  if (cloud && !device && (!data.project_id || !data.key_reused || data.key || data.kind === "device")) return false;
  try {
    const response = await fetchImpl(`${target}/api/v3/me`, {
      headers: { authorization: `Bearer ${key}` }, redirect: "error", signal,
    });
    if (!response.ok) return false;
    const identity = (await response.json())?.data?.subject?.id;
    return identity === data.subject_id &&
      (!data.space_id || response.headers.get("x-everos-space-id") === data.space_id);
  } catch {
    return false;
  }
}
