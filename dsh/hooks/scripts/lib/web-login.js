/** User commands only. A link is never a credential or an approval. */
import { execFile } from "node:child_process";
import { isConnected, isLoopback, normalizeUrl, resolveLang } from "./config.js";
import { createClient, deadline } from "./everos.js";
import { cloudSettings } from "./connection.js";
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
  if (!isConnected(config) || !url) return zh ?
    "\u8bf7\u5148\u7528\u9080\u8bf7\u8fde\u63a5 EverOS\uff0c\u518d\u4ece\u8fd9\u91cc\u767b\u5f55\u7f51\u9875\u7248\u3002" :
    "Connect this agent to EverOS before signing in to the web console.";
  if (command.error) return zh ?
    "\u672a\u786e\u8ba4\u767b\u5f55\u3002\u8bf7\u4ece\u4f60\u81ea\u5df1\u6253\u5f00\u7684 EverOS \u767b\u5f55\u9875\u590d\u5236\u5b8c\u6574\u547d\u4ee4\u3002" :
    "Sign-in not confirmed. Copy the full command from your own EverOS sign-in page.";
  const cloud = cloudSettings(config);
  if (url === cloud.gateway) {
    if (command.code || !cloud.web) return "Use the EverOS Cloud website to sign in.";
    open(cloud.web);
    return cloud.web;
  }
  if (!isLoopback(url) && !url.startsWith("https://")) return zh ?
    "\u8bf7\u4f7f\u7528\u56e2\u961f\u7684 HTTPS \u5730\u5740\u767b\u5f55 EverOS \u7f51\u9875\u7248\u3002" :
    "Use the team's HTTPS address for browser sign-in.";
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
      "\u5df2\u786e\u8ba4\u3002\u8bf7\u56de\u5230\u7f51\u9875\u6838\u5bf9\u8d26\u53f7\uff0c\u70b9\u51fb\u300c\u7ee7\u7eed\u300d\u3002" :
      "Confirmed. Check the account in your browser and choose Continue.";
  } catch (error) {
    if (error.status === 429) return zh ? "\u8bf7\u6c42\u592a\u591a\uff0c\u8bf7\u7a0d\u540e\u518d\u8bd5\u3002" : "Please wait before trying again.";
    if (error.status === 410) return zh ?
      "\u8fd9\u4e2a\u8bf7\u6c42\u5df2\u8fc7\u671f\u6216\u5df2\u5904\u7406\u3002\u8bf7\u4ece\u540c\u4e00\u4e2a\u5de5\u4f5c\u53f0\u91cd\u65b0\u767b\u5f55\u3002" :
      "This request is no longer available. Start again on the same workspace.";
  }
  return zh ? "\u767b\u5f55\u672a\u786e\u8ba4\u3002\u8bf7\u68c0\u67e5\u5f53\u524d\u8d26\u53f7\u548c\u5de5\u4f5c\u53f0\uff0c\u6216\u4f7f\u7528\u4e2a\u4eba\u5bc6\u94a5\u767b\u5f55\u3002" :
    "Could not confirm. Check your account and workspace or sign in with your personal key.";
}
