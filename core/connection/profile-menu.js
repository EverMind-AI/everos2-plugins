// A tool can open a chooser. Only the host's private form or the one-time
// loopback page can select a row. No profile, key or action comes from the model.
import { overrides } from "#everos/configuration";
import { createHash } from "node:crypto";
import { load as loadProfile } from "#everos/profiles";
import { useChinese } from "./connection-summary.js";
import { includesCredential } from "#everos/credentials";
import { applyProfileChoice, label } from "./profiles.js";
import { pairingStatus, reviewMarker } from "#everos/authorization";

import { profileActions, profilePrompt } from "#everos/interaction";
const inactive = { ok: false, message: "Check the saved connection and try again. No selection was made." };
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function choicesFor(config, env) {
  const file = config.globalFile ?? config.clientConfig;
  const pool = loadProfile(file);
  const snapshot = digest(pool);
  const zh = useChinese(config, env);
  const rows = [];
  const actions = profileActions(zh);
  for (const [name, entry] of Object.entries(pool.profiles)) {
    if (includesCredential(name) || /[\p{Cc}\p{Cf}]/u.test(name)) continue;
    const display = label(name, entry) +
      (name === config.profile && !config.needsApproval ? (zh ? "（当前）" : " (current)") : "") +
      (name === pool.default ? (zh ? "（默认）" : " (default)") : "");
    for (const [action, title] of Object.entries(actions)) {
      rows.push({ action, name, title: title + " · " + display });
    }
  }
  const prompt = profilePrompt(rows, zh);
  const unchanged = () => {
    try { return config.isCurrent() && snapshot === digest(loadProfile(file)); }
    catch { return false; }
  };
  return { prompt, snapshot, unchanged, zh, rows,
    apply: (index, active = unchanged) => applyProfileChoice(config, pool, rows[index], { zh, active }) };
}

export async function chooseSaved(config, env, switchPrompt) {
  if (!switchPrompt || config.profileError || config.independent) return inactive;
  const fixed = overrides(env);
  if (fixed.key || fixed.profile || fixed.address) {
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
    const { startReview } = await import("#everos/review");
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
