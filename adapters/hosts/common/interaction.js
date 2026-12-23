export { askWorkspace, reviewWorkspace } from "../interaction/workspace-review.js";
import { includesCredential } from "#everos/credentials";
import { openReview } from "./web-login.js";

// Format the scope that was read before the prompt. Only a trusted host
// control supplies a decision. The core rechecks identity and scope on return.
export async function askRecording(ask, { label, target, outside, enabled, zh }, key) {
  const question = zh
    ? `${label} · ${target}。更改对共用此密钥的所有助手生效，不补传历史。` +
      (outside ? "开启后，项目外的新对话会上传到这里生成仅本人可见的个人记忆。" : "今后匹配所有可写项目时均可自动记录。")
    : `${label} · ${target}. Affects all assistants sharing this key. No history is imported. ` +
      (outside ? "When on, new conversations outside projects are uploaded here for private memory." : "Include all writable projects when their location matches.");
  if (includesCredential(question) || question.includes(key)) throw Error("Unsafe recording prompt.");
  const change = outside ? enabled ? zh ? "关闭项目外记忆" : "Turn off personal memory" : zh ? "开启项目外记忆" : "Turn on personal memory" : zh ? "允许所有匹配的可写项目" : "Allow all matching writable projects";
  const choice = await ask?.({ question, label: zh ? "自动记忆" : "Automatic memory", choices: [change, zh ? "保持当前设置" : "Keep current settings"] });
  if (!ask || choice === "browser") return "unsupported";
  if (choice === 0) return "accept";
  if (choice === 1 || choice === "cancel") return "cancel";
  return ["busy", "timed_out"].includes(choice) ? choice : "unanswered";
}

export async function presentReview(result, env) {
  const opened = await openReview(result, env);
  const webOnly = result.data?.status === "web_only";
  const state = webOnly ? "web_only" : "awaiting_confirmation";
  result.data = { ...result.data, status: state, submitted: false, browser_requested: opened, session_recording: "not_verified" };
  const step = opened
    ? "A browser launch was requested. Do not open a second tab or assume the page was seen."
    : "The plugin could not open a browser. If you have a browser tool, open the private page once. Otherwise do not claim it opened.";
  const fallback = webOnly
    ? "Ask the person to click the invitation in their original message. This does not connect this assistant."
    : "If no browser is available, tell the user explicitly: expand the everos_join tool result and click '本人核验 / Verify' there. If tool details are hidden, click the invitation in the original message to join on the web only, then connect this assistant separately using the same account.";
  // Only this private tool result contains the page. No original invitation,
  // confirmation URL or application secret belongs in a generated reply.
  const summary = result.message.replaceAll(result.reviewUrl, "").trim();
  result.message = [
    "Nothing submitted by this step. Only personal verification is pending. No project binding or automatic saving is verified. Never promise this conversation will sync, even after approval.",
    summary, step, fallback,
    "Use only the private browser for this link. Do not copy it into replies, commands or logs. Do not poll or ask the user to report back.",
    ...(webOnly ? [] : ["本人核验 / Verify", result.reviewUrl]),
  ].join("\n");
}

export function profileActions(zh) {
  return zh ? { here: "仅当前助手", default: "全局默认", forget: "仅从本机移除" }
    : { here: "Only this assistant", default: "Set as default", forget: "Remove locally" };
}

export function profilePrompt(rows, zh) {
  return {
    label: zh ? "选择连接" : "Choose a connection",
    question: zh ? "仅当前助手只改变本助手。全局默认同时影响跟随默认连接的助手，不影响其他单独指定的助手。移除只清除本机配置，不撤销服务端凭据。取消将保持原设置。" :
      "Switch only this assistant or change the default for assistants that follow it. Other pinned assistants keep their connections. Local removal does not revoke the credential. Cancel to keep your settings.",
    choices: rows.map((row, i) => (i + 1) + ". " + row.title),
  };
}

export function switchOptions(config, target, env) {
  const current = config.url;
  const same = current === target;
  const zh = config.lang === "zh" || (config.lang === "auto" && /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || ""));
  const question = zh
    ? "当前服务为 " + current + "。\n" + (same ? "此次邀请可能使用不同身份。" : "邀请来自 " + target + "。") +
      "\n仅为当前助手继续连接？其他助手保持不变。"
    : "Current service: " + current + "\n" + (same ? "This may use another identity on the same service." : "Invitation for: " + target) +
      "\nContinue for this assistant only? Other assistants stay connected as before.";
  return { question, label: zh ? "仅当前助手" : "Continue for this assistant only", zh };
}
