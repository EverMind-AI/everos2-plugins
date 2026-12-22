import { choicesFor } from "../../../core/connection/profile-menu.js";

const page = "/plugins/connections";

export function profilesPage(ctx, config, snapshot) {
  const menu = choicesFor(config, process.env);
  if (snapshot !== menu.snapshot) throw Error();
  const remove = menu.rows.map(row => row.action === "forget");
  return {
    page, unchanged: menu.unchanged,
    info: { assistant: config.assistant, ...menu.prompt, remove, zh: menu.zh },
    present(origin) {
      const link = origin + page + "#pair=" + config.assistant + "." + ctx.challenge;
      const match = ctx.challenge.slice(0, 8).toUpperCase().match(/.{4}/g).join(" ");
      const message = menu.zh ? "本机插件在随机端口开启了一次性选择页，尚未更改服务地址。请核对 " + match + "。仅限本人，10 分钟内有效。\n" :
        "The plugin opened a one-time page on a random local port. Your service has not changed. Check " + match + " before confirming. Private link, valid for 10 minutes.\n";
      process.stdout.end(JSON.stringify({ ok: true, pending: true, message: message + link }));
    },
    valid(body) {
      if (!body.accept) return Object.keys(body).length === 2;
      return Object.keys(body).length === 4 && Number.isSafeInteger(body.index) && !!menu.rows[body.index] &&
        body.remove === remove[body.index];
    },
    async accept(body) {
      const result = await menu.apply(body.index, () => ctx.active() && menu.unchanged());
      return { status: result.ok ? "saved" : "failed", message: result.message };
    },
  };
}
