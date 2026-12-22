// A host prompt or a one-use page can authorize this assistant only. Neither
// receives a key. The invitation stays in memory until the user decides.
import { AGENT_NAME } from "../../../ports/constants.js";
import { connectHere, sameService } from "../../../core/connection/switch-connection.js";
export { chooseConnection } from "../../../core/connection/switch-connection.js";

import { switchOptions as options } from "../common/interaction.js";
export { options };

const page = "/plugins/switch";

export function switchPage(ctx, config, { current, selected, application }) {
  if (!sameService(config, process.env, selected, ctx.target)) throw new Error("Connection changed.");
  const prompt = options({ ...config, url: current }, ctx.target, process.env);
  return {
    page,
    unchanged: () => sameService(config, process.env, selected, ctx.target),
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
      const result = await connectHere(config, ctx.code, process.env, ctx.target, selected, application);
      if (!result.ok) return { status: "failed" };
      if (result.data?.status === "pending_approval") return { status: "pending_approval" };
      if (result.pending) return result.reviewUrl ? { status: "review", url: result.reviewUrl } : { status: "failed" };
      return { status: result.data?.status === "joined" ? "joined" : "failed" };
    },
  };
}
