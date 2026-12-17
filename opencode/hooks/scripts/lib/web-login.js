/** User commands only. A link is never a credential or an approval. */
import { execFile } from "node:child_process";
import { isConnected, isLoopback, normalizeUrl, resolveLang } from "./config.js";
import { createClient, deadline } from "./everos.js";
import { onboarding } from "./connection.js";
import { serviceFor } from "./service.js";
import { readStateDetail } from "./state.js";
import { AGENT_NAME, COMMAND_DEADLINE_MS } from "./constants.js";

function open(url) {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return;
  const app = process.platform === "darwin" ? "/usr/bin/open" :
    process.platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? "/usr/bin/xdg-open" : null;
  // Sandboxed and remote hosts may have no browser. Always include the address.
  if (app) execFile(app, [url], { timeout: 2500 }, () => {});
}

export async function webLogin(command, input, { config }) {
  const zh = resolveLang(config.lang, input.prompt) === "zh";
  const url = normalizeUrl(config.url);
  if (config.profileError || config.needsApproval) return onboarding(config);
  if (!isConnected(config) || !url) return zh ?
    "\u8bf7\u5148\u7528\u9080\u8bf7\u8fde\u63a5 EverOS\uff0c\u518d\u4ece\u8fd9\u91cc\u767b\u5f55\u7f51\u9875\u7248\u3002" :
    "Connect this agent to EverOS before signing in to the web console.";
  if (command.error) return zh ?
    "\u672a\u786e\u8ba4\u767b\u5f55\u3002\u8bf7\u4ece\u4f60\u81ea\u5df1\u6253\u5f00\u7684 EverOS \u767b\u5f55\u9875\u590d\u5236\u5b8c\u6574\u547d\u4ee4\u3002" :
    "Sign-in not confirmed. Copy the full command from your own EverOS sign-in page.";
  const service = serviceFor(config, url);
  if (service.browserLogin) {
    if (command.code || !service.web) return "Sign in on the EverOS website.";
    open(service.web);
    return service.web;
  }
  if (!isLoopback(url) && !url.startsWith("https://")) return zh ?
    "请使用 EverOS 服务的 HTTPS 地址登录网页版。" :
    "Use the service's HTTPS address for browser sign-in.";
  if (!command.code) {
    const link = url + "/#web-login/" + AGENT_NAME;
    open(link);
    const note = isLoopback(url) ? (zh ? "\uff08\u4ec5\u9650\u672c\u673a\uff09" : " (this computer only)") : "";
    return (zh ? "\u6253\u5f00 EverOS \u7f51\u9875\u7248" : "Open EverOS") + note + "\n" + link;
  }
  const state = readStateDetail(config.dataDir, input.session_id ?? "unknown");
  if (!state.ok || !state.state.upload) return "EverOS is off or paused here. Confirm from another connected conversation.";
  try {
    const result = await createClient({ ...config, url }).approveWebLogin(command.code, deadline(COMMAND_DEADLINE_MS));
    if (result?.approved) return zh ?
      "已确认。请回到网页核对身份，点击「继续」。" :
      "Confirmed. Check your identity in the browser and choose Continue.";
  } catch (error) {
    if (error.status === 429) return zh ? "\u8bf7\u6c42\u592a\u591a\uff0c\u8bf7\u7a0d\u540e\u518d\u8bd5\u3002" : "Please wait before trying again.";
    if (error.status === 410) return zh ?
      "\u8fd9\u4e2a\u8bf7\u6c42\u5df2\u8fc7\u671f\u6216\u5df2\u5904\u7406\u3002\u8bf7\u4ece\u540c\u4e00\u4e2a\u5de5\u4f5c\u53f0\u91cd\u65b0\u767b\u5f55\u3002" :
      "This request is no longer available. Start again on the same workspace.";
  }
  return zh ? "登录未确认。请核对身份和服务地址，或回到网页重新登录。" :
    "Could not confirm. Check your identity and service or start again in your browser.";
}
