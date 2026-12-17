import store from "./profile-store.cjs";
import { normalizeUrl } from "./config.js";

import { cloudSettings } from "./service.js";
export { cloudSettings, redemptionRoute, verifyConnection } from "./service.js";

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
    if (response.status === 401) return "EverOS: the saved key was rejected. Request a fresh personal connection and choose Connect separately for this assistant. No connection was changed.";
    if (response.status === 403 && body?.error?.code === "pending_approval") {
      return "EverOS: waiting for admin approval. Repeat this confirmation after approval. Memory stays off.";
    }
    const who = response.ok && body?.data?.subject?.id;
    if (!who || (saved.subject && saved.subject !== who) ||
        (saved.space_id && response.headers.get("x-everos-space-id") !== saved.space_id)) {
      return "EverOS: could not verify the identity and service. Memory stays off.";
    }
    const now = store.select(clientConfig, assistant, { EVEROS_AUTH__CLIENT_CONFIG:clientConfig }, false);
    if (now.pending !== needsApproval) return changed;
    store.approve(clientConfig, assistant, needsApproval);
    return "EverOS: confirmed " + profile + " for " + assistant + ". Only future messages within the existing memory scope can be saved.";
  } catch {
    return "EverOS: verification failed. Memory stays off. Check the service and retry.";
  }
}

export function onboarding(config, env = process.env) {
  if (config.profileError) return "EverOS: " + config.profileError + " Memory is off.";
  if (config.needsApproval) {
    const prefix = {pi: "/everos ", dsh: "/everos-", opencode: "/everos:"}[config.assistant] ?? "everos ";
    const confirm = prefix + "confirm " + config.needsApproval.slice(0, 8);
    const list = prefix + "profile list";
    const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
    const zh = config.lang === "zh" || (config.lang === "auto" && /^zh(?:[-_.]|$)/i.test(locale));
    return (zh ? [
      `自动记忆已暂停。连接已变更为「${config.profile}」（${config.url}）。`,
      `请用 ${list} 核对身份，再选「仅当前助手」「全局默认」或「取消」。`,
      "复用同一连接的助手共用记忆设置，撤销后都会断开。独立连接可以只断开当前助手。",
      "确认是同一 EverOS 身份且要复用时，请本人输入",
      confirm,
    ] : [
      `Automatic memory is paused. Your target changed to "${config.profile}" (${config.url}).`,
      `Check the identity with ${list}. Choose this assistant only, shared default, or cancel.`,
      "Reuse shares memory settings. Revoking the connection disconnects all assistants using it. Connect separately to disconnect just this assistant later.",
      "Only if you recognize this identity and want to reuse the connection, type",
      confirm,
    ]).join("\n");
  }
  const { web } = cloudSettings(config, env);
  return "EverOS is not connected. Use everos_join with the original invitation or connection code. " +
    "For a new connection without an invitation, use connect to sign in" + (web ? " at " + web : "") + ". " +
    "Open the private review link for the user. Only the user may choose whether to include personal memory and confirm. " +
    "For local entry, run node hooks/scripts/lib/join.js --stdin in the plugin directory. Never ask for an API key.";
}

// Tool descriptions guide the assistant. Keep setup flags out of the user's prompt.
export function joinInstructions(config) {
  const prompt = onboarding(config);
  if (!config.needsApproval) return prompt;
  return "Show these options in the user's language. Keep the command exact. Never confirm for the user. " +
    "To choose a different target, have the user type everos profile list. For a separate connection, offer everos profile add here.\n" +
    prompt;
}
