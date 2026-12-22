/** Invitations are model-readable but never memory. Only private setup codes
 * are consumed locally. No hook may infer an intent to join from prose. */
import { invitationForAssistant, containsPrivateInput, hasPermanentKey, privateCodeTarget } from "#everos/invitation";
import { setupEvent, promptSession, sessionEvent } from "#everos/host-input";
export { invitationForAssistant, containsPrivateInput as privateInput };
import { normalizeUrl } from "#everos/configuration";
import { readStateDetail } from "#everos/session-store";
import { projectReply } from "#everos/authorization";

const HELP = "EverOS: use the plugin’s private input for one-time codes. Nothing was sent.";

export function consumeProjectReply(input, config, detail) {
  const session = promptSession(input);
  if (!session || !config.key) return null;
  const current = detail ?? readStateDetail(config.dataDir, session);
  return projectReply(config, session, sessionEvent(input).prompt, current.ok && current.state.upload &&
    current.state.destination !== "personal" && !config.needsApproval && !config.profileError);
}

// Pass a single validated intent to the same service adapter and personal
// confirmation flow as everos_join. The raw prompt never reaches that adapter.
export async function consumePrivateInput(input, config, projectPrompt) {
  try {
    const { raw, id, session, cwd, request } = setupEvent(input);
    if (raw.length > 32768) return HELP;
    if (hasPermanentKey(raw)) return "EverOS: do not send a permanent key. Revoke the exposed key and use a one-time connection code.";
    const zh = /[\u4e00-\u9fff]/u.test(raw);
    const help = zh ? "EverOS：请在插件的私密输入框使用一次性连接码。本次未提交。" : HELP;
    if (!request) return help;
    const detail = readStateDetail(config.dataDir, id ?? "unknown");
    if (!detail.ok || !detail.state.upload || detail.state.destination === "personal") {
      return "EverOS: this conversation is paused or restricted to personal memory. Start a new conversation to connect.";
    }
    const { redeemInvite } = await import("./redeem-invite.js");
    const code = request.input;
    const target = privateCodeTarget(code);
    if (!target || (request.expected && normalizeUrl(request.expected) !== target)) return help;
    const result = await redeemInvite({
      rawCode: code, review: true, config: zh ? { ...config, lang: "zh" } : config, cwd,
      promptSession: projectPrompt ? undefined : session,
      switchPrompt: projectPrompt ?? (() => "browser"),
    });
    if (result.reviewUrl) {
      const { openReview } = await import("#everos/browser");
      await openReview(result);
    }
    return result.message || help;
  } catch {
    // Hook hosts normally fail open on exceptions. Do not log the input,
    // redispatch to a model or retry a possibly consumed single-use code.
    return "EverOS: check the connection status before trying again. The plugin kept this message private.";
  }
}
