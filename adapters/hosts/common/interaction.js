export { askWorkspace, reviewWorkspace } from "../interaction/workspace-review.js";
import { includesCredential } from "#everos/credentials";
import { confirmationFeedback } from "../../../core/onboarding/onboarding-feedback.js";
import { openReview } from "./web-login.js";

// Format the scope that was read before the prompt. Only a trusted host
// control supplies a decision. The core rechecks identity and scope on return.
export async function askRecording(ask, { label, target, enabled, zh }, key) {
  const question = zh
    ? `${label} · ${target}。此设置按你的账号同步到所有编程助手，不会翻看以前的历史对话。开启后，在非项目文件夹聊天时自动保存仅自己可见的个人记忆；不影响已加入的团队项目。`
    : `${label} · ${target}. Applies to your account across all connected assistants. Past conversations are not imported. When on, chats outside team projects save to your private personal memory without affecting team projects.`;
  if (includesCredential(question) || question.includes(key)) throw Error("Unsafe recording prompt.");
  const change = enabled
    ? (zh ? "关闭非项目文件夹（个人记忆）" : "Turn off personal memory outside projects")
    : (zh ? "开启非项目文件夹（个人记忆）" : "Turn on personal memory outside projects");
  const choice = await ask?.({ question, label: zh ? "自动记忆" : "Automatic memory", choices: [change, zh ? "保持当前设置" : "Keep current settings"] });
  if (!ask || choice === "browser") return "unsupported";
  if (choice === 0) return "accept";
  if (choice === 1 || choice === "cancel") return "cancel";
  return ["busy", "timed_out"].includes(choice) ? choice : "unanswered";
}

// The agent inspects this chat's visible browser tools before joining. The hint
// selects presentation only. No URL or confirmation can come from a tool argument.
export async function presentReview(result, env, browser, launch = openReview, {view, zh} = {}) {
  const opened = browser === "system" && await launch(result, env, false, true);
  const webOnly = result.data?.status === "web_only";
  const state = webOnly ? "web_only" : "awaiting_confirmation";
  result.data = { ...result.data, status: state, submitted: false, browser_requested: opened, session_recording: "not_verified" };
  const summary = result.message.replaceAll(result.reviewUrl, "").trim();
  if (webOnly) {
    result.message = [summary, opened ? "Leave confirmation to the person in EverOS."
      : "Open the original invitation once in the visible in-app browser, then the default browser if unavailable.", "Web access only. No assistant connection."].join("\n");
    return;
  }
  // Keep private review URLs out of chat. Only a navigation-only, session-bound
  // link can be offered as a clickable fallback. Never retry the invitation.
  const system = browser === "system";
  const action = await result.navigation?.().catch(() => null);
  const feedback = "After confirming in EverOS, the person can say “连接好了” or “I’ve confirmed” here to check the result. Use the chat language. Only the person may confirm.";
  if (system || result.navigation) {
    delete result.navigation;
    delete result.reviewUrl;
    if (view === "onboarding") {
      result.presentation = confirmationFeedback({action, opened, system, check:result.check, zh});
      return;
    }
    const fallback = action
      ? "If the page did not open, show this clickable link in this chat only. Never run it in a shell or log it.\n[确认连接](" + action + ")"
      : "No local link is available. Use a private confirmation control only if actually present. Otherwise explain this limitation and refer to the original console. Never guess an address or repeat the invitation.";
    result.message = [
      summary,
      opened ? "Browser launch requested. Do not open another page."
        : system ? "The system browser could not open. Show the next step immediately without waiting."
        : !action ? "No local navigation is available for this session."
        : "Open the supplied link once in the visible in-app browser. On failure try a supported private default-browser action.",
      fallback,
      !opened && (system || !action) ? 'Check once with everos_status(purpose="status") without waiting. If already verified, skip the prompt.'
        : 'If opened, check once with everos_status(purpose="continue"). If opening fails, use purpose="status" without waiting. Skip the prompt if already verified.',
      feedback,
    ].join("\n");
    return;
  }
  // A private host action may still navigate when loopback is unavailable.
  result.message = [
    summary, feedback,
    "Open once in the visible in-app browser. If unavailable, use a private default browser action or point to Confirm connection. Never run a shell command.",
    'Before replying, check the original request once with everos_status(purpose="continue"). Follow its current result.',
    "Only the person may confirm. Explain a different verified host using only its hostname. Never echo this link in chat, commands or logs.",
    "确认连接 / Confirm connection", result.reviewUrl,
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
