/** Private setup input is consumed at the host boundary, before prompt caches or model calls. */
import { literalInput } from "./command-input.js";
import { includesCredential } from "./credentials.js";
import { isLoopback, normalizeUrl } from "./config.js";
import { readStateDetail } from "./state.js";
import { projectReply } from "./pairing.js";

const CODE = /^evr-inv-[a-z2-7]{16,}$/i;
const TEAM_CODE = /^(?:[A-Z2-7]{26}|(?=[a-z]*[2-7])[a-z2-7]{26})$/;
const KEY = /evk_[a-z0-9_-]{8,}|evr-key-[a-z0-9_-]{24,}/i;
const HELP = "EverOS: paste just one original invitation or one-time connection code in a new message. Nothing was sent by the plugin.";

const GUIDE = "https://github.com/EverMind-AI/everos2-plugins/blob/main/CONNECT.md";

// Unwrap only an entire Claude Code paste with matching boundary IDs. Do
// not change how the host recognizes commands, quotes or tool results.
function invitationText(raw) {
  const paste = /^<pasted_content id="([a-z0-9_-]{1,96})">\r?\n([^<>]+?)\r?\n<\/pasted_content id="\1">$/gim;
  const text = literalInput(raw.replace(paste, "$2")).trim();
  if (!text || text.length > 16384) return "";
  // A clipboard paste may be duplicated, with or without a line break.
  // Reduce only identical complete copies, never pick the first of two codes.
  const half = text.length / 2;
  if (Number.isInteger(half) && text.slice(half) === text.slice(0, half)) return text.slice(half);
  const codes = text.match(/evr-inv-[a-z2-7]+|\/join\/[a-z2-7]{26}(?![a-z0-9])/gi) ?? [];
  if (codes.length < 2) return text;
  if (new Set(codes).size !== 1) return "";
  const end = text.indexOf(codes[0]) + codes[0].length;
  const first = text.slice(0, end);
  let rest = text.slice(end).trim();
  while (rest.startsWith(first)) rest = rest.slice(first.length).trim();
  return rest ? "" : first;
}

// A short share has only a label and URL. A full share has three more
// fixed lines. Never choose an endpoint or grant access from the labels.
function labeledInvitation(lines) {
  const title = lines[0];
  const input = lines.at(-1);
  if (includesCredential(title) || !/^https?:\/\/[^\s<>"']+$/i.test(input)) return null;
  const zh = title.startsWith("\u9080\u8bf7\u4f60\u52a0\u5165 EverOS \u56e2\u961f\u8bb0\u5fc6\uff08");
  if (lines.length === 5) {
    const steps = zh ? [
      "\u76f4\u63a5\u628a\u8fd9\u6bb5\u6d88\u606f\u53d1\u7ed9\u4f60\u7684\u7f16\u7a0b Agent \u5373\u53ef\u81ea\u52a8\u63a5\u5165\uff1a",
      "\u8bf7\u6309 GitHub \u4ed3\u5e93 EverMind-AI/everos2-plugins \u7684 CONNECT.md \u63a5\u5165\u3002\u5148\u8ba9\u6211\u786e\u8ba4\u9080\u8bf7\uff0c\u518d\u6309\u9700\u5b89\u88c5\u6216\u66f4\u65b0\u5230\u6700\u65b0\u7248\u3002",
      "\u539f\u94fe\u63a5\u8bf7\u4fdd\u5bc6\uff0c\u7528 everos_join \u5904\u7406\uff0c\u4e0d\u91cd\u590d\u7533\u8bf7\u3002\u6838\u9a8c\u8eab\u4efd\u548c\u6743\u9650\u540e\u518d\u544a\u77e5\u7ed3\u679c\u3002",
    ] : [
      "Send this message to your coding agent to connect automatically:",
      "Follow CONNECT.md in the GitHub repository EverMind-AI/everos2-plugins. Let me confirm the invitation first, then install or update to the latest plugin if needed.",
      "Keep the link private. Use everos_join with the original link, never reapply, and verify my identity and access before reporting success.",
    ];
    if (!steps.every((step, i) => step === lines[i + 1])) return null;
  }
  const url = new URL(input);
  const validName = value => value && Array.from(value).length <= 256 &&
    !/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069<>\xb7]|:\/\/|www\.|evr-(?:inv|key)-|evk_|#pair=/iu.test(value);
  if (url.hash) {
    if (!/^#invite=evr-inv-[a-z2-7]{16,2040}$/i.test(url.hash)) return null;
    const workspace = url.host + url.pathname.replace(/\/+$/, "");
    const prefix = zh ? "\u9080\u8bf7\u4f60\u52a0\u5165 EverOS \u56e2\u961f\u8bb0\u5fc6\uff08\u5de5\u4f5c\u533a\uff1a" : "Join EverOS team memory (workspace: ";
    const start = prefix + workspace + " \xb7 ";
    const end = zh ? "\uff09\u3002" : ").";
    if (!title.startsWith(start) || !title.endsWith(end)) return null;
    const scope = title.slice(start.length, -end.length);
    const project = zh ? "\u9879\u76ee\uff1a" : "project: ";
    if (scope !== (zh ? "\u4e0d\u542b\u9879\u76ee" : "no project") &&
        !(scope.startsWith(project) && validName(scope.slice(project.length)))) return null;
    return { input, kind: "workspace" };
  }
  const match = /^Join EverOS team memory \(Memory Space: ([^\xb7]+) \xb7 (?:no project|project: (.+))\)\.$/u.exec(title);
  if (!match || !validName(match[1]) || (match[2] && !validName(match[2]))) return null;
  const expected = match[2] ? /^\/join\/evr-inv-[a-z2-7]{16,2040}$/i : /^\/join\/[a-z2-7]{26}$/i;
  return expected.test(url.pathname) ? { input, kind: "invite" } : null;
}

function assistantCard(lines) {
  const [title, note] = lines;
  const last = lines.at(-1);
  if (includesCredential(title)) return null;
  const en = /^Join EverOS team memory(?: \(project: [\p{L}\p{M}\p{N} ._+-]{1,80}\))?\.$/u.test(title) &&
    note === "Send this message to your coding agent to connect automatically:";
  const zh = /^\u9080\u8bf7\u4f60\u52a0\u5165 EverOS \u56e2\u961f\u8bb0\u5fc6(?:\uff08\u9879\u76ee\uff1a[\p{L}\p{M}\p{N} ._+-]{1,80}\uff09)?\u3002$/u.test(title) &&
    note === "\u76f4\u63a5\u628a\u8fd9\u6bb5\u6d88\u606f\u53d1\u7ed9\u4f60\u7684\u7f16\u7a0b Agent \u5373\u53ef\u81ea\u52a8\u63a5\u5165\uff1a";
  if (!en && !zh) return null;
  if (lines.length === 4) {
    const instruction = en
      ? "Install or update the official EverOS 2.0 plugin (EverMind-AI/everos2-plugins) to the latest version, then join using the link below."
      : "\u8bf7\u5b89\u88c5\u6216\u66f4\u65b0\u6700\u65b0\u7248 EverOS 2.0 \u5b98\u65b9\u63d2\u4ef6\uff08EverMind-AI/everos2-plugins\uff09\uff0c\u518d\u7528\u4e0b\u65b9\u94fe\u63a5\u52a0\u5165\u3002";
    if (lines[2] === instruction) {
      // Validate the full URL against the encoded service in consumePrivateInput.
      return /^https?:\/\/[^\s<>"']+\/#invite=evr-inv-[a-z2-7]{16,}$/i.test(last)
        ? { input: last, kind: "workspace" } : null;
    }
    // Older invitations included a guide URL and a separate labeled code.
    const legacy = en
      ? "Install or update the EverOS 2.0 plugin to the latest version, then join with everos_join. Official guide: " + GUIDE
      : "\u8bf7\u5148\u5b89\u88c5\u6216\u66f4\u65b0\u5230\u6700\u65b0\u7248 EverOS 2.0 \u63d2\u4ef6\uff0c\u518d\u7528 everos_join \u52a0\u5165\u3002\u5b98\u65b9\u6307\u5357\uff1a" + GUIDE;
    if (lines[2] !== legacy) return null;
  }
  const input = en ? /^Invitation code:\s*(\S+)$/.exec(last)?.[1]
    : /^\u9080\u8bf7\u7801[\uff1a:]\s*(\S+)$/.exec(last)?.[1];
  return input && CODE.test(input) && input.length <= 2048 ? { input, kind: "workspace" } : null;
}

// Only exact first-party cards and standalone codes or links convey intent.
// Never search arbitrary prose for an invitation and redeem the first match.
function card(lines) {
  if (lines.length === 2 || lines.length === 5) {
    const invitation = labeledInvitation(lines);
    if (invitation) return invitation;
  }
  const [title, note] = lines;
  if (lines.length === 3 || lines.length === 4) {
    const invitation = assistantCard(lines);
    if (invitation) return invitation;
  }
  if (lines.length === 3) {
    const en = /^(?:Join our team in EverOS|Join me on the .+ project in EverOS)\.$/.test(title) &&
      /^(?:An admin will review your request\. Joining won’t upload your past sessions|You can follow the team’s work without uploading your past sessions)\.$/.test(note);
    const zh = /^\u9080\u8bf7\u4f60\u52a0\u5165(?:\u6211\u4eec\u7684 EverOS \u5de5\u4f5c\u533a| EverOS \u7684\u300c.+\u300d\u9879\u76ee)\u3002$/.test(title) &&
      /^(?:\u7ba1\u7406\u5458\u901a\u8fc7\u7533\u8bf7\u540e\u5373\u53ef\u52a0\u5165|\u52a0\u5165\u540e\u5c31\u80fd\u67e5\u770b\u56e2\u961f\u8fdb\u5c55)\u3002\u4f60\u7684\u5386\u53f2\u4f1a\u8bdd\u4e0d\u4f1a\u81ea\u52a8\u4e0a\u4f20\u3002$/.test(note);
    if ((en || zh) && !includesCredential(title)) return { input: lines[2], kind: "workspace" };
  }
  if (lines.length === 7 && !includesCredential(lines.slice(0, 6)) &&
      lines[3].includes(GUIDE)) {
    const en = ["Help me join the EverOS 2.0 project in the last line.", "Help me join EverOS 2.0 using the invitation in the last line."].includes(title) &&
      note.startsWith("Check everos_status first.") && lines[2].startsWith("Use my existing account for this workspace.") &&
      lines[3].startsWith("I can use the website directly.") && lines[4].startsWith("Do not reapply.") &&
      lines[5].startsWith("Use everos_status to verify this assistant");
    const zh = ["请帮我加入最后一行邀请的 EverOS 2.0 项目。", "请帮我用最后一行的邀请加入 EverOS 2.0。"].includes(title) &&
      note.startsWith("先检查 everos_status。") && lines[2].startsWith("优先沿用我在这个工作区的已有账号") &&
      lines[3].startsWith("我可以直接用网页") && lines[4].startsWith("不要重复申请。") &&
      lines[5].startsWith("用 everos_status 核实助手身份");
    if (en || zh) return { input: lines[6], kind: "workspace" };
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

function promptSession(input) {
  const id = input.session_id;
  return typeof id === "string" && id.trim() && id !== "unknown" && id !== "default" &&
    !input.agent_id && !input.subagent_id ? id : undefined;
}

export function consumeProjectReply(input, config, detail) {
  const session = promptSession(input);
  if (!session || !config.key) return null;
  const current = detail ?? readStateDetail(config.dataDir, session);
  return projectReply(config, session, input.prompt, current.ok && current.state.upload &&
    current.state.destination !== "personal" && !config.needsApproval && !config.profileError);
}

// Pass a single validated intent to the same service adapter and personal
// confirmation flow as everos_join. The raw prompt never reaches that adapter.
export async function consumePrivateInput(input, config, projectPrompt) {
  try {
    const raw = String(input.prompt ?? "").trim();
    if (raw.length > 32768) return HELP;
    const text = invitationText(raw);
    if (KEY.test(input.prompt)) return "EverOS: do not send a permanent key. Revoke the exposed key and use a one-time connection code.";
    const zh = /[\u4e00-\u9fff]/u.test(raw);
    const help = zh ? "EverOS\uff1a\u8bf7\u5355\u72ec\u53d1\u9001\u4e00\u4efd\u5b8c\u6574\u9080\u8bf7\u6216\u4e00\u4e2a\u9080\u8bf7\u7801\u3002\u5c1a\u672a\u63d0\u4ea4\u7533\u8bf7\u3002" : HELP;
    if (!text) return help;
    const request = /[\r\n]/.test(text) ? card(text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) : { input: text };
    if (!request) return help;
    const detail = readStateDetail(config.dataDir, input.session_id ?? "unknown");
    if (!detail.ok || !detail.state.upload || detail.state.destination === "personal") {
      return "EverOS: this conversation is paused or restricted to personal memory. Start a new conversation to connect.";
    }
    const { decodeInviteEngine, isWorkspaceInvite, redeemInvite } = await import("./join.js");
    let code = request.input;
    if (/^https?:\/\/[^\s<>"']+$/i.test(code)) {
      const link = new URL(code);
      if (link.username || link.password || link.search || (link.protocol !== "https:" && !isLoopback(link.href))) return help;
      if (link.hash) {
        if (!link.hash.startsWith("#invite=") || request.kind === "invite") return help;
        code = link.hash.slice(8);
        if (!CODE.test(code) || !decodeInviteEngine(code) || decodeInviteEngine(code) !== normalizeUrl(link.href)) return help;
      } else if (!/^\/join\/(?:[a-z2-7]{26}|evr-inv-[a-z2-7]{16,})$/i.test(link.pathname) || request.kind === "workspace") return help;
    } else if (request.kind === "invite" || (!CODE.test(code) && !TEAM_CODE.test(code))) return help;
    if (request.kind === "workspace" && !isWorkspaceInvite(code)) return help;
    if (CODE.test(code)) {
      const target = decodeInviteEngine(code);
      if (!target || (request.expected && normalizeUrl(request.expected) !== target)) return help;
    }
    const result = await redeemInvite({
      rawCode: code, review: true, config: zh ? { ...config, lang: "zh" } : config, cwd: input.cwd,
      promptSession: projectPrompt ? undefined : promptSession(input),
      switchPrompt: projectPrompt ?? (() => "browser"),
    });
    if (result.reviewUrl) {
      const { openReview } = await import("./web-login.js");
      await openReview(result);
    }
    return result.message || help;
  } catch {
    // Hook hosts normally fail open on exceptions. Do not log the input,
    // redispatch to a model or retry a possibly consumed single-use code.
    return "EverOS: check the connection status before trying again. The plugin kept this message private.";
  }
}
