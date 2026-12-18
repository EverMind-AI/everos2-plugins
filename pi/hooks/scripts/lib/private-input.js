/** Private setup input is consumed at the host boundary, before prompt caches or model calls. */
import { literalInput } from "./command-input.js";
import { includesCredential } from "./credentials.js";
import { isLoopback, normalizeUrl } from "./config.js";
import { readStateDetail } from "./state.js";

const CODE = /^evr-inv-[a-z2-7]{16,}$/i;
const TEAM_CODE = /^(?:[A-Z2-7]{26}|(?=[a-z]*[2-7])[a-z2-7]{26})$/;
const KEY = /evk_[a-z0-9_-]{8,}|evr-key-[a-z0-9_-]{24,}/i;
const HELP = "EverOS: paste just one original invitation or one-time connection code in a new message. Nothing was sent by the plugin.";

// Only exact first-party cards and standalone codes or links convey intent.
// Never search arbitrary prose for an invitation and redeem the first match.
function card(lines) {
  const [title, note] = lines;
  if (lines.length === 3) {
    const en = /^(?:Join our team in EverOS|Join me on the .+ project in EverOS)\.$/.test(title) &&
      /^(?:An admin will review your request\. Joining won’t upload your past sessions|You can follow the team’s work without uploading your past sessions)\.$/.test(note);
    const zh = /^\u9080\u8bf7\u4f60\u52a0\u5165(?:\u6211\u4eec\u7684 EverOS \u5de5\u4f5c\u533a| EverOS \u7684\u300c.+\u300d\u9879\u76ee)\u3002$/.test(title) &&
      /^(?:\u7ba1\u7406\u5458\u901a\u8fc7\u7533\u8bf7\u540e\u5373\u53ef\u52a0\u5165|\u52a0\u5165\u540e\u5c31\u80fd\u67e5\u770b\u56e2\u961f\u8fdb\u5c55)\u3002\u4f60\u7684\u5386\u53f2\u4f1a\u8bdd\u4e0d\u4f1a\u81ea\u52a8\u4e0a\u4f20\u3002$/.test(note);
    if ((en || zh) && !includesCredential(title)) return { input: lines[2], kind: "workspace" };
  }
  if (lines.length === 7 && title.startsWith("Help me join this EverOS Cloud 2.0 invitation and connect this assistant.") &&
      note.startsWith("Check everos_status and the installed plugins first.") &&
      lines[2].startsWith("Official setup for Codex (everos@everos2): ") && lines[3].startsWith("Other assistants: ") &&
      lines[4].startsWith("Use everos_join with the complete original invitation URL below.") &&
      lines[5].startsWith("Show me the private approval link and matching characters.") &&
      !includesCredential(lines.slice(0, 6))) return { input: lines[6], kind: "invite" };
  const device = /^Connect EverOS to (.+) on this device\. Use only (https?:\/\/\S+) as the EverOS service\.$/.exec(title);
  if (device && (lines.length === 4 || (lines.length === 5 && lines[2] === "Ask me to review and trust the EverOS hooks in /hooks.")) &&
      note.startsWith("Use the installed EverOS plugin’s everos_join tool with the one-time code below.") &&
      lines.at(-2).startsWith("Do not replace an existing connection without confirmation.") &&
      !includesCredential(lines.slice(0, -1)) && CODE.test(lines.at(-1))) {
    return { input: lines.at(-1), kind: "device", expected: device[2] };
  }
  return null;
}

export function privateInput(prompt) {
  return includesCredential(prompt) || /evr-inv-[a-z2-7]+/i.test(prompt);
}

// Pass a single validated intent to the same service adapter and personal
// confirmation flow as everos_join. The raw prompt never reaches that adapter.
export async function consumePrivateInput(input, config) {
  try {
    const text = literalInput(input.prompt);
    if (KEY.test(input.prompt)) return "EverOS: do not send a permanent key. Revoke the exposed key and use a one-time connection code.";
    if (!text || text.length > 16384) return HELP;
    const request = /[\r\n]/.test(text) ? card(text.split(/\r?\n/)) : { input: text };
    if (!request) return HELP;
    const detail = readStateDetail(config.dataDir, input.session_id ?? "unknown");
    if (!detail.ok || !detail.state.upload || detail.state.destination === "personal") {
      return "EverOS: this conversation is paused or restricted to personal memory. Start a new conversation to connect.";
    }
    const { decodeInviteEngine, redeemInvite } = await import("./join.js");
    let code = request.input;
    if (/^https?:\/\/[^\s<>"']+$/i.test(code)) {
      const link = new URL(code);
      if (link.username || link.password || link.search || (link.protocol !== "https:" && !isLoopback(link.href))) return HELP;
      if (link.hash) {
        if (!link.hash.startsWith("#invite=") || request.kind === "invite") return HELP;
        code = link.hash.slice(8);
        if (!CODE.test(code) || !decodeInviteEngine(code) || decodeInviteEngine(code) !== normalizeUrl(link.href)) return HELP;
      } else if (!/^\/join\/(?:[a-z2-7]{26}|evr-inv-[a-z2-7]{16,})$/i.test(link.pathname) || request.kind === "workspace") return HELP;
    } else if (request.kind === "invite" || (!CODE.test(code) && !TEAM_CODE.test(code))) return HELP;
    if (CODE.test(code)) {
      const target = decodeInviteEngine(code);
      if (!target || (request.expected && normalizeUrl(request.expected) !== target)) return HELP;
    }
    const result = await redeemInvite({ rawCode: code, review: true, config, cwd: input.cwd, switchPrompt: async () => "browser" });
    return result.message || HELP;
  } catch {
    // Hook hosts normally fail open on exceptions. Do not log the input,
    // redispatch to a model or retry a possibly consumed single-use code.
    return "EverOS: check the connection status before trying again. The plugin kept this message private.";
  }
}
