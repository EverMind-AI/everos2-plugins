import { isConnected, normalizeUrl, resolveLang } from "#everos/configuration";
import { browserAccess } from "#everos/website";
import { openWebsite } from "#everos/browser";
import { sessionEvent } from "#everos/host-input";
import { readStateDetail } from "#everos/session-store";
import { AGENT_NAME } from "../../ports/constants.js";
import { onboarding } from "../connection/connect.js";

export async function webLogin(command, input, { config, env }) {
  const event = sessionEvent(input);
  const zh = resolveLang(config.lang, event.prompt) === "zh";
  const url = normalizeUrl(config.url);
  if (config.profileError || config.needsApproval) return onboarding(config);
  if (!isConnected(config) || !url) return zh ?
    "\u8bf7\u5148\u7528\u9080\u8bf7\u8fde\u63a5 EverOS\uff0c\u518d\u4ece\u8fd9\u91cc\u767b\u5f55\u7f51\u9875\u7248\u3002" :
    "Connect this agent to EverOS before signing in to the web console.";
  if (command.error) return zh ?
    "\u672a\u786e\u8ba4\u767b\u5f55\u3002\u8bf7\u4ece\u4f60\u81ea\u5df1\u6253\u5f00\u7684 EverOS \u767b\u5f55\u9875\u590d\u5236\u5b8c\u6574\u547d\u4ee4\u3002" :
    "Sign-in not confirmed. Copy the full command from your own EverOS sign-in page.";
  const access = browserAccess(config, AGENT_NAME, env);
  if (access.kind === "website" || access.kind === "unavailable") {
    if (command.code || !access.url) return "Sign in on the EverOS website.";
    openWebsite(access.url);
    return access.url;
  }
  if (access.kind === "insecure") return zh ?
    "请使用 EverOS 服务的 HTTPS 地址登录网页版。" :
    "Use the service's HTTPS address for browser sign-in.";
  if (!command.code) {
    const link = access.url;
    openWebsite(link);
    const note = access.local ? (zh ? "\uff08\u4ec5\u9650\u672c\u673a\uff09" : " (this computer only)") : "";
    return (zh ? "\u6253\u5f00 EverOS \u7f51\u9875\u7248" : "Open EverOS") + note + "\n" + link;
  }
  const state = readStateDetail(config.dataDir, event.id ?? "unknown");
  if (!state.ok || !state.state.upload) return "EverOS is off or paused here. Confirm from another connected conversation.";
  const outcome = await access.approve(command.code);
  if (outcome === "approved") return zh ?
      "已确认。请回到网页核对身份，点击「继续」。" :
      "Confirmed. Check your identity in the browser and choose Continue.";
  if (outcome === "limited") return zh ? "\u8bf7\u6c42\u592a\u591a\uff0c\u8bf7\u7a0d\u540e\u518d\u8bd5\u3002" : "Please wait before trying again.";
  if (outcome === "gone") return zh ?
      "\u8fd9\u4e2a\u8bf7\u6c42\u5df2\u8fc7\u671f\u6216\u5df2\u5904\u7406\u3002\u8bf7\u4ece\u540c\u4e00\u4e2a\u5de5\u4f5c\u53f0\u91cd\u65b0\u767b\u5f55\u3002" :
      "This request is no longer available. Start again on the same workspace.";
  return zh ? "登录未确认。请核对身份和服务地址，或回到网页重新登录。" :
    "Could not confirm. Check your identity and service or start again in your browser.";
}
