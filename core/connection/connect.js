import { approve as approveProfile, fingerprint as fingerprintProfile, load as loadProfile, selectLocal } from "#everos/profiles";
import { normalizeUrl } from "#everos/configuration";

import { connectionEntry, credentialStatus } from "#everos/identity";

// Only the host's literal user-input command dispatches this function. Never
// accept approval through an MCP argument or replay a transcript command.
export async function confirmShared(config, code, fetchImpl) {
  const { clientConfig, assistant, needsApproval, profile, url } = config;
  const changed = "EverOS: no matching confirmation. Check status and retry.";
  if (!needsApproval || code !== needsApproval.slice(0, 8)) return changed;
  try {
    const saved = loadProfile(clientConfig).profiles[profile];
    if (!saved || fingerprintProfile(profile, saved) !== needsApproval || normalizeUrl(saved.url) !== url) return changed;
    const status = await credentialStatus({ ...saved, spaceId: saved.space_id }, url, fetchImpl, AbortSignal.timeout(8000));
    if (status === "rejected") return "EverOS: the saved key was rejected. Reconnect as the same person using a fresh personal connection code. No connection was changed.";
    if (status === "pending_approval") {
      return "EverOS: waiting for admin approval. Repeat this confirmation after approval. Memory stays off.";
    }
    if (status !== "verified") {
      return "EverOS: could not verify the identity and service. Memory stays off.";
    }
    const now = selectLocal(clientConfig, assistant);
    if (now.pending !== needsApproval) return changed;
    approveProfile(clientConfig, assistant, needsApproval);
    return "EverOS: confirmed " + profile + " for " + assistant + ". Only future messages within the existing memory scope can be saved.";
  } catch {
    return "EverOS: verification failed. Memory stays off. Check the service and retry.";
  }
}

export function onboarding(config, env = process.env) {
  if (config.profileError) return "EverOS: " + config.profileError + " Memory is off.";
  if (config.needsApproval) {
    const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
    const zh = config.lang === "zh" || (config.lang === "auto" && /^zh(?:[-_.]|$)/i.test(locale));
    return (zh ? [
      `自动记忆已暂停。连接已变更为「${config.profile}」（${config.url}）。`,
      "请让助手打开已保存的连接。核对身份后选择「仅当前助手」「全局默认」或「取消」。",
      "复用同一连接的助手共用记忆设置，撤销后都会断开。独立连接可以只断开当前助手。",
      "请本人核对是否为同一 EverOS 身份，再决定是否复用。",
    ] : [
      `Automatic memory is paused. Your target changed to "${config.profile}" (${config.url}).`,
      "Ask your assistant to open saved connections. Check the identity. Choose this assistant only, shared default, or cancel.",
      "Reuse shares memory settings. Revoking the connection disconnects all assistants using it. Connect separately to disconnect just this assistant later.",
      "Choose only an identity you recognize.",
    ]).join("\n");
  }
  const zh = config.lang === "zh" || (config.lang !== "en" && /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || ""));
  const hint = connectionEntry(config, env).hint;
  if (zh) return "尚未接入 EverOS。已有邀请时请使用原邀请。" + hint + "保留现有身份和记录设置，不要向本人索取密钥。";
  return "EverOS is not connected. Use the original invitation if available. " + hint +
    " Preserve the current identity and recording settings. Never ask for an API key.";
}

// Tool descriptions guide the assistant. Keep setup flags out of the user's prompt.
export function joinInstructions(config) {
  if (config.needsApproval) return "Use everos_join with code connections to offer the user's saved choices. Never confirm for the user.";
  if (config.key) return "Use the existing verified identity. Submit a requested project invitation once. Check progress with everos_status. Never start another sign-in for the same identity.";
  return onboarding(config);
}
