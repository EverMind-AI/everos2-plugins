// A host prompt or a one-use page can authorize this assistant only. Neither
// receives a key. The invitation stays in memory until the user decides.
import { loadConfig, normalizeUrl } from "./config.js";
import { AGENT_NAME } from "./constants.js";
import { includesCredential } from "./credentials.js";
import { redeemInvite } from "./join.js";
import { startReview } from "./join-review.js";
import { pairingStatus, reviewMarker } from "./pairing.js";
import { cloudSettings } from "./service.js";

const changed = { ok: false, message: "The connection changed. Your invitation was not used. Check the current connection and try again." };
const busy = { ok: false, message: "A connection request is already open. Finish it or cancel it before trying again." };
const page = "/plugins/switch";

function options(config, target, env) {
  const current = config.url;
  const same = current === target;
  const zh = config.lang === "zh" || (config.lang === "auto" && /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || ""));
  const question = zh
    ? "当前服务为 " + current + "。\n" + (same ? "此次邀请可能使用不同身份。" : "邀请来自 " + target + "。") +
      "\n仅为当前助手继续连接？其他助手保持不变。核验后可以设为默认。"
    : "Current service: " + current + "\n" + (same ? "This may use another identity on the same service." : "Invitation for: " + target) +
      "\nContinue for this assistant only? Other assistants stay connected as before. You can make this the default after verification.";
  return { question, label: zh ? "仅当前助手" : "Continue for this assistant only", zh };
}

function sameService(config, env, selected) {
  const { gateway, web } = cloudSettings(config, env);
  return gateway === selected.gateway && web === selected.web;
}

async function connectHere(config, rawCode, env, target, selected) {
  if (!config.isCurrent() || !sameService(config, env, selected)) return changed;
  // Re-enter the normal flow without the old key or model-supplied identity
  // fields. The person's browser still decides on membership and memory.
  return redeemInvite({ config, rawCode, env, review: true, url: target });
}

export async function chooseConnection({ config, target, rawCode, env, switchPrompt }) {
  if (!config.url || !target || normalizeUrl(target) !== target ||
      includesCredential(target) || includesCredential(config.url) ||
      typeof rawCode !== "string" || rawCode.length > 16384 || target.length > 2048) {
    return { ok: false, message: "Check the service address and use one original invitation." };
  }
  const independent = loadConfig(env, { assistant: config.assistant, independent: true });
  if (independent.profileError || !config.isCurrent()) return changed;
  if (pairingStatus(config, env)?.connection === "pending") return busy;
  const selected = cloudSettings(config, env);
  const prompt = options(config, target, env);
  const answer = await switchPrompt(prompt);
  if (answer === "busy") return busy;
  if (!config.isCurrent() || !independent.isCurrent() || !sameService(config, env, selected)) return changed;
  if (answer === "here") return connectHere(independent, rawCode, env, target, selected);
  if (answer !== "browser") return { ok: false, message: prompt.zh ? "已取消，原连接不变。" : "Cancelled. Your previous connection is unchanged." };
  return startReview({ code: rawCode, target, switching: { current: config.url, selected }, independent: true,
    baseline: reviewMarker(independent).baseline }, env);
}

export function switchPage(ctx, config, { current, selected }) {
  if (!sameService(config, process.env, selected)) throw new Error("Connection changed.");
  const prompt = options({ ...config, url: current }, ctx.target, process.env);
  return {
    page,
    unchanged: () => sameService(config, process.env, selected),
    info: { assistant: AGENT_NAME, current, target: ctx.target },
    valid: body => Object.keys(body).length === 2,
    present(origin) {
      const url = origin + page + "#pair=" + AGENT_NAME + "." + ctx.challenge;
      const match = ctx.challenge.slice(0, 8).toUpperCase().match(/.{4}/g).join(" ");
      const message = prompt.question + "\n" + url + "\n" + (prompt.zh
        ? "这是本机插件在随机端口开启的一次性确认页，目标服务仍为上述地址。请在本机核对 " + match + " 后选择。链接 10 分钟内有效。远程机器打不开此页时，请在目标服务的网页加入，获准后用本人的一次性个人连接码单独连接。"
        : "The plugin opened this one-time page on a random local port. The target service above is unchanged. On this computer, check " + match + " and choose for yourself within 10 minutes. Never forward this link. If the remote page is unreachable, join on the intended service in your browser. After approval, connect this assistant separately with your personal connection code.");
      process.stdout.end(JSON.stringify({ ok: true, pending: true, reviewUrl: url, message }));
    },
    async accept() {
      if (!ctx.active()) return { status: "failed" };
      const result = await connectHere(config, ctx.code, process.env, ctx.target, selected);
      if (!result.ok) return { status: "failed" };
      if (result.pending) {
        const url = result.message.split("\n").find(line => /^https?:\/\/\S+#pair=[a-z-]+\.[a-f0-9]{64}(?:\.connected)?$/.test(line));
        return url ? { status: "review", url } : { status: "failed" };
      }
      return { status: result.data?.status === "pending_approval" ? "pending_approval" : "joined" };
    },
  };
}
