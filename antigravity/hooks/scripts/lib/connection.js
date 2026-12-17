import store from "./profile-store.cjs";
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

// Only the host's literal user-input command dispatches this function. Never
// accept approval through an MCP argument or replay a transcript command.
export async function confirmShared(config, code, fetchImpl = globalThis.fetch) {
  const { clientConfig, assistant, needsApproval, profile, url } = config;
  const changed = "EverOS: no matching confirmation. Check status and retry.";
  if (!needsApproval || code !== needsApproval.slice(0, 8)) return changed;
  try {
    const saved = store.load(clientConfig).profiles[profile];
    if (!saved || store.fingerprint(profile, saved) !== needsApproval || normalizeUrl(saved.url) !== url) return changed;
    const response = await fetchImpl(url + "/api/v3/me", {
      headers: { authorization: "Bearer " + saved.key }, redirect: "error", signal: AbortSignal.timeout(8000),
    });
    const body = await response.json().catch(() => null);
    if (response.status === 403 && body?.error?.code === "pending_approval") {
      return "EverOS: waiting for admin approval. Repeat this confirmation after approval. Memory stays off.";
    }
    const who = response.ok && body?.data?.subject?.id;
    if (!who || (saved.subject && saved.subject !== who) ||
        (saved.space_id && response.headers.get("x-everos-space-id") !== saved.space_id)) {
      return "EverOS: could not verify the identity or space. Memory stays off.";
    }
    const now = store.select(clientConfig, assistant, { EVEROS_AUTH__CLIENT_CONFIG:clientConfig }, false);
    if (now.pending !== needsApproval) return changed;
    store.approve(clientConfig, assistant, needsApproval);
    return "EverOS: confirmed " + profile + " for " + assistant + ". Memory is available from the next message.";
  } catch {
    return "EverOS: verification failed. Memory stays off. Check the service and retry.";
  }
}

export function onboarding(config, env = process.env) {
  if (config.profileError) return "EverOS: " + config.profileError + " Memory is off.";
  if (config.needsApproval) {
    const command = {pi: "/everos confirm", dsh: "/everos-confirm", opencode: "/everos:confirm"}[config.assistant] ?? "everos confirm";
    const confirm = `${command} ${config.needsApproval.slice(0, 8)}`;
    const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
    const zh = config.lang === "zh" || (config.lang === "auto" && /^zh(?:[-_.]|$)/i.test(locale));
    return (zh ? [
      `\u53d1\u73b0 EverOS \u8fde\u63a5\u300c${config.profile}\u300d\uff08${config.url}\uff09`,
      "\u590d\u7528\u8fde\u63a5\uff08\u63a8\u8350\uff09\u3000\u65e0\u9700\u91cd\u65b0\u767b\u5f55\uff0c\u64a4\u9500\u65f6\u5171\u7528\u7684\u52a9\u624b\u90fd\u4f1a\u65ad\u5f00\u3002",
      "\u72ec\u7acb\u8fde\u63a5\u3000\u91cd\u65b0\u6388\u6743\u540e\uff0c\u53ef\u53ea\u65ad\u5f00\u8fd9\u4e2a\u52a9\u624b\u3002",
      "\u540c\u4e00\u8d26\u53f7\u3001\u540c\u4e00\u7a7a\u95f4\uff0c\u4e24\u79cd\u65b9\u5f0f\u5171\u4eab\u8bb0\u5fc6\u3002",
      "\u5982\u9700\u590d\u7528\uff0c\u8bf7\u672c\u4eba\u8f93\u5165",
      confirm,
    ] : [
      `Saved EverOS connection "${config.profile}" (${config.url})`,
      "Reuse (recommended) \u2014 no new sign-in. Revoking it disconnects all assistants using it.",
      "Connect separately \u2014 authorize again to disconnect just this assistant later.",
      "With the same account and space, both use the same memories.",
      "To reuse, type this yourself",
      confirm,
    ]).join("\n");
  }
  const { web } = cloudSettings(config, env);
  return `Cloud: call everos_join with the complete original team or project link, or with "cloud" to authorize an assistant. Alternatively, sign in at ${web ?? "your configured Cloud console"}, select a Memory Space and generate a connection code for this assistant. ` +
    "Already have a code? Use everos_join or run node hooks/scripts/lib/join.js --stdin locally in the plugin directory. " +
    "Self-hosted OSS: use the desktop app or your server's invite. Never ask for an API key.";
}

// Tool descriptions guide the assistant. Keep setup flags out of the user's prompt.
export function joinInstructions(config) {
  const prompt = onboarding(config);
  if (!config.needsApproval) return prompt;
  return "Show these options in the user's language. Keep the command exact. Never confirm for the user. " +
    "Only if they choose separate access, use node hooks/scripts/lib/join.js --independent --stdin in the plugin directory.\n" +
    prompt;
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
