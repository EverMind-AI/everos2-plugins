// A literal command or the person's private selection can change the local pool.
import { LOCAL_COMMAND_PREFIX } from "../../ports/constants.js";
import { approve as approveProfile, fingerprint as fingerprintProfile, hasLegacyProfile, load as loadProfile, update as updateProfile } from "#everos/profiles";
import { loadConfig, normalizeUrl, overrides } from "#everos/configuration";
import { includesCredential } from "#everos/credentials";
import { credentialStatus, envHint } from "#everos/identity";
import { cancelPairing } from "#everos/authorization";

function localAction(input) {
  // These aliases are accepted by the host's literal profile command only.
  if (input === "取消") return "cancel";
  if (input === "列表") return "list";
  return input.replace(/^仅当前助手 +/, "here ").replace(/^(?:设为默认|全局默认) +/, "default ");
}
export function label(name, entry) {
  const display = value => value && !/^(?:[a-f0-9-]{24,}|[a-z]+_[a-f0-9-]{18,})$/i.test(value) ? value : null;
  return [name, normalizeUrl(entry.url) || "invalid service", display(entry.subject), display(entry.space_id)].filter(Boolean).map(value =>
    includesCredential(value) || String(value).includes(entry.key) ? "[hidden]" : String(value).replace(/[\p{Cc}\p{Cf}]/gu, "")).join(" · ");
}

// Keep only the last displayed local removal within this process. A direct
// explicit legacy forget remains supported, with no new persistent state.
const shownRemovals = new Map();
export async function manageProfiles(input, config, env = process.env) {
  const fixed = overrides(env);
  if (config.envKey || fixed.key) return envHint;
  if (fixed.profile || fixed.address)
    return "A local EVEROS_PROFILE or EVEROS_URL override is active. Unset it before switching.";
  const file = config.globalFile ?? config.clientConfig;
  const cmd = LOCAL_COMMAND_PREFIX + "profile ";
  const zh = config.lang === "zh" || (config.lang === "auto" && /^zh/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || "")) || /[\u4e00-\u9fff]/.test(input);
  const usage = zh ? "输入 " + cmd + "列表 查看连接，输入 " + cmd + "取消 保持不变。"
    : "Type " + cmd + "list to see connections or " + cmd + "cancel to keep the current one.";
  input = localAction(input);
  try {
    const pool = loadProfile(file);
    const scope = JSON.stringify([file, config.assistant]);
    if (input === "cancel") {
      shownRemovals.delete(scope);
      cancelPairing(config, env);
      return zh ? "已取消，原连接不变。" : "Cancelled. Saved connections are unchanged.";
    }
    if (!input || input === "list") {
      const choices = Object.entries(pool.profiles).map(([name, entry]) => {
        const title = label(name, entry) +
          (name === config.profile && !config.needsApproval ? (zh ? "（当前助手）" : " (selected)") : "") +
          (name === pool.default ? (zh ? "（默认）" : " (default)") : "");
        if (includesCredential(name) || /[\p{Cc}\p{Cf}]/u.test(name)) return title;
        const here = cmd + (zh ? "仅当前助手 " : "here ") + name;
        const shared = cmd + (zh ? "设为默认 " : "default ") + name;
        return [title, here, ...(name === pool.default ? [] : [shared]), cmd + "remove " + name].join("\n");
      });
      if (!choices.length) return zh ? "还没有连接。请发来邀请，或让我帮你连接 EverOS。" :
        "No saved connections. Send your invitation or ask to connect to EverOS.";
      return [...choices, zh ? "选一行由本人发送。设为默认前会核验身份，移除需再次确认。取消请发送 " + cmd + "取消"
        : "Send one command yourself. Setting a new default verifies your identity. Removal requires confirmation. Cancel with " + cmd + "cancel."].join("\n\n");
    }
    if (input.startsWith("add here ")) {
      const { redeemInvite } = await import("../onboarding/redeem-invite.js");
      const local = loadConfig(env, { assistant: config.assistant, independent: true });
      const result = await redeemInvite({ rawCode: input.slice(9).trim(), config: local, env, review: true });
      return result.message;
    }
    const choice = /^(here|default|remove|forget) (.+)$/.exec(input);
    if (!choice) return usage;
    const [, action, raw] = choice;
    if (action === "forget" && !raw.endsWith(" confirm")) return usage;
    const name = (action === "forget" ? raw.slice(0, -8) : raw).trim();
    const target = pool.profiles[name];
    if (!target || includesCredential(name)) return "No matching saved connection. " + usage;
    const description = label(name, target);
    if (action === "forget") {
      const shown = shownRemovals.get(scope);
      if (shown?.name === name && shown.signature !== fingerprintProfile(name, target)) {
        return zh ? "原连接已变更，请重新选择。" : "The saved connection changed. Choose again.";
      }
      shownRemovals.delete(scope);
    }
    if (action === "remove") {
      shownRemovals.set(scope, { name, signature: fingerprintProfile(name, target) });
      return zh ? "只从本机移除「" + description + "」？服务端仍然有效。确认请输入 " + cmd + "forget " + name + " confirm，取消请输入 " + cmd + "取消。"
        : "Remove " + description + " from this computer? This does not revoke the server key. Type " + cmd + "forget " + name + " confirm or " + cmd + "cancel.";
    }
    return (await applyProfileChoice(config, pool, { action, name }, { zh, literal: true })).message;
  } catch {
    return "Could not change connections. Check the saved profiles and retry. " + usage;
  }
}

export async function applyProfileChoice(config, pool, { action, name }, { zh, literal = false, active } = {}) {
  const host = config.assistant;
  const file = config.globalFile ?? config.clientConfig;
  const target = pool.profiles[name];
  const error = message => ({ ok: false, message });
  const changed = error(zh ? "原连接已变更，请重新选择。" : "The saved connection changed. Choose again.");
  if (!target || !["here", "default", "forget"].includes(action) || (active && !active())) return changed;
  const legacy = hasLegacyProfile(file, host);
  const id = fingerprintProfile(name, target);
  try {
    if (action !== "forget" && (!literal || (action === "default" && name !== pool.default))) {
      const url = normalizeUrl(target.url);
      const status = url && await credentialStatus({ ...target, url, spaceId: target.space_id }, url, undefined, AbortSignal.timeout(8000));
      if (status !== "verified") {
        if (status === "pending_approval") return error(zh ? "请等审批通过后再切换。原连接不变。" : "Wait for approval before switching. Your current connection is unchanged.");
        return error(zh ? "暂时无法核验此身份。请检查连接后重试，原连接不变。" : "Could not verify this identity. Check the connection and try again. Your connection is unchanged.");
      }
    }
    if (active && !active()) return changed;
    updateProfile(file, data => {
      if (pool.default !== data.default || pool.assistants[host] !== data.assistants[host] ||
          (pool.default && fingerprintProfile(pool.default, pool.profiles[pool.default]) !== fingerprintProfile(data.default, data.profiles[data.default])) ||
          !data.profiles[name] || fingerprintProfile(name, data.profiles[name]) !== id)
        throw new Error("Connection changed.");
      if (action === "forget") {
        if (Object.entries(data.assistants).some(([other, value]) => value === name && other !== host))
          throw new Error("Bound");
        if (data.assistants[host] === name && legacy) throw new Error("Legacy");
        if (data.assistants[host] === name) {
          // Old and CLI bindings might not have a receipt. Removal is not
          // confirmation to start sending future conversations to the default.
          if (data.default && data.default !== name) approveProfile(file, host, id);
          delete data.assistants[host];
        }
        if (data.default === name) data.default = null;
        delete data.profiles[name];
      } else if (action === "here") {
        data.assistants[host] = name;
      } else {
        data.default = name;
        if (legacy) data.assistants[host] = name;
        else delete data.assistants[host];
      }
    });
    if (action !== "forget") approveProfile(file, host, id);
    const description = label(name, target);
    const message = zh ? (action === "forget" ? "仅从本机移除了 " : action === "here" ? "仅当前助手使用 " : "默认连接已设为 ") +
      description + "。其他已单独指定连接的助手不变。" :
      (action === "forget" ? "Removed locally: " : action === "here" ? "Only this assistant: " : "New default: ") +
      description + ". Other pinned assistants keep their existing connections.";
    return { ok: true, message };
  } catch (e) {
    if (e.message === "Legacy") return error("An earlier installation still uses this connection. Select another connection for this assistant before removing it.");
    if (e.message === "Bound") return error("Other assistants are pinned here. Switch them before removing this connection.");
    return error("Could not change connections. Check the saved profiles and retry.");
  }
}
