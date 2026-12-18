// A tool can open a chooser. Only the host's private form or the one-time
// loopback page can select a row. No profile, key or action comes from the model.
import { createHash } from "node:crypto";
import store from "./profile-store.cjs";
import { useChinese } from "./connection-summary.js";
import { includesCredential } from "./credentials.js";
import { applyProfileChoice, label } from "./profiles.js";
import { pairingStatus, reviewMarker } from "./pairing.js";

const page = "/plugins/connections";
const inactive = { ok: false, message: "Check the saved connection and try again. No selection was made." };
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function choicesFor(config, env) {
  const file = config.globalFile ?? config.clientConfig;
  const pool = store.load(file);
  const snapshot = digest(pool);
  const zh = useChinese(config, env);
  const rows = [];
  const actions = zh ? { here: "仅当前助手", default: "全局默认", forget: "仅从本机移除" }
    : { here: "Only this assistant", default: "Set as default", forget: "Remove locally" };
  for (const [name, entry] of Object.entries(pool.profiles)) {
    if (includesCredential(name) || /[\p{Cc}\p{Cf}]/u.test(name)) continue;
    const display = label(name, entry) +
      (name === config.profile && !config.needsApproval ? (zh ? "（当前）" : " (current)") : "") +
      (name === pool.default ? (zh ? "（默认）" : " (default)") : "");
    for (const [action, title] of Object.entries(actions)) {
      rows.push({ action, name, title: title + " · " + display });
    }
  }
  const prompt = {
    label: zh ? "选择连接" : "Choose a connection",
    question: zh ? "仅当前助手只改变本助手。全局默认同时影响跟随默认连接的助手，不影响其他单独指定的助手。移除只清除本机配置，不撤销服务端凭据。取消将保持原设置。" :
      "Switch only this assistant or change the default for assistants that follow it. Other pinned assistants keep their connections. Local removal does not revoke the credential. Cancel to keep your settings.",
    choices: rows.map((row, i) => (i + 1) + ". " + row.title),
  };
  const unchanged = () => {
    try { return config.isCurrent() && snapshot === digest(store.load(file)); }
    catch { return false; }
  };
  return { prompt, snapshot, unchanged, zh, rows,
    apply: (index, active = unchanged) => applyProfileChoice(config, pool, rows[index], { zh, active }) };
}

export async function chooseSaved(config, env, switchPrompt) {
  if (!switchPrompt || config.profileError || config.independent) return inactive;
  if (["EVEROS_KEY", "EVEROS_PROFILE", "EVEROS_URL"].some(k => env[k]?.trim())) {
    return { ok: false, message: "A local connection override is active. Remove it before switching." };
  }
  if (pairingStatus(config, env)?.connection === "pending") {
    return { ok: false, message: "Finish or cancel the current authorization before switching." };
  }
  const menu = choicesFor(config, env);
  if (!menu.rows.length) return { ok: false, message: "No saved connections. Ask to connect to EverOS first." };
  const index = await switchPrompt(menu.prompt);
  if (!menu.unchanged()) return inactive;
  if (index === "browser") {
    const { startReview } = await import("./join-review.js");
    return startReview({ profiles: menu.snapshot, baseline: reviewMarker(config).baseline }, env);
  }
  const cancelled = { ok: false, message: menu.zh ? "已取消，原连接不变。" : "Cancelled. Saved connections are unchanged." };
  const row = Number.isSafeInteger(index) && menu.rows[index];
  if (!row) return cancelled;
  if (row.action === "forget") {
    const answer = await switchPrompt({ question: row.title + "?", label: menu.zh ? "确认移除" : "Confirm local removal" });
    if (answer !== "here") return cancelled;
  }
  const result = await menu.apply(index);
  // A tool may report the outcome, never the person's list or private selection.
  return result.ok ? { ok: true, message: "Your choice was saved. Check EverOS status before continuing." } : result;
}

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
