// Status is a read-only view. A verified identity and permission to remember
// something are separate from the host actually capturing a conversation.
import { includesCredential } from "./credentials.js";
import { assistantScope, createClient } from "./everos.js";

export function useChinese(config, env = process.env) {
  return config.lang === "zh" || (config.lang !== "en" && /^zh(?:[-_.]|$)/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || ""));
}

// Never use an ID as a display name, including an ID returned as its own name.
export function displayName(row, key) {
  const value = typeof row?.name === "string" ? row.name.trim() : "";
  if (!value || value === row.id || value.length > 80 || includesCredential(value) ||
    (key && value.includes(key)) || /[\p{Cc}\p{Cf}<>"“”「」]|[a-f0-9-]{24,}/iu.test(value)) return "";
  return value;
}

export function connectionSummary(me, scope, {
  key, zh = false, reused = false, joinedProject, sessionProject, hooks,
} = {}) {
  const say = (en, cn) => zh ? cn : en;
  const name = displayName(me?.subject, key);
  const who = name ? say(` as “${name}”`, `，当前身份为「${name}」`) : "";
  const parts = [say(`EverOS: ${reused ? "already connected" : "connected"}${who}.`, `${reused ? "已在使用" : "已连接"} EverOS${who}。`)];
  const projects = Array.isArray(me?.projects) ? me.projects.filter(p => p?.id && !p.archived_at) : [];
  const projectName = p => {
    const label = displayName(p, key);
    return label ? say(`“${label}”`, `「${label}」`) : "";
  };
  if (joinedProject) {
    const joined = projects.find(p => p.id === joinedProject);
    parts.push(joined
      ? say(`You have access to ${projectName(joined) || "the invited project"}.`, `你已能访问${projectName(joined) || "受邀项目"}。`)
      : say("Project access has not been verified yet.", "尚未核实受邀项目的访问权限。"));
  }
  if (hooks === "disabled" || hooks === "untrusted") {
    parts.push(say("Automatic memory is off in Codex. Review EverOS in /hooks.", "Codex 的自动记忆尚未启用。请在 /hooks 查看 EverOS。"));
  }
  if (!scope) {
    parts.push(say("Automatic memory is paused until the settings can be checked.", "暂时无法核实设置，自动记忆已暂停。"));
  } else {
    const allowed = projects.filter(p => ["admin", "member"].includes(p.access) &&
      (scope.project_ids === null || scope.project_ids.includes(p.id)));
    if (sessionProject === null) {
      parts.push(say("This conversation is outside projects.", "本次对话不属于任何项目。"));
    } else if (sessionProject !== undefined) {
      const matching = allowed.find(p => p.id === sessionProject);
      parts.push(matching
        ? say(`This conversation can use memory in ${projectName(matching) || "its project"}.`, `本次对话允许使用${projectName(matching) || "当前项目"}的记忆。`)
        : say("Automatic memory is paused for this project.", "当前项目未获自动记忆权限，已暂停记录。"));
    } else if (scope.project_ids === null) {
      parts.push(say("Project memory applies only in matching projects you can edit.", "项目记忆仅适用于匹配且你可编辑的项目。"));
    } else if (!allowed.length) {
      parts.push(say("No project is currently eligible for automatic memory.", "当前没有已获自动记忆权限的项目。"));
    } else {
      const labels = allowed.map(projectName);
      const names = labels.length <= 3 && labels.every(Boolean) && new Set(labels).size === labels.length
        ? labels.join(say(", ", "、")) : say(`${allowed.length} approved projects`, `${allowed.length} 个已授权项目`);
      parts.push(say(`Project memory is limited to conversations matching ${names}.`, `项目记忆仅适用于匹配${names}的对话。`));
    }
    parts.push(scope.outside_projects
      ? say("Personal memory outside projects is allowed.", "已允许项目外个人记忆。")
      : say("Personal memory outside projects is off.", "项目外的对话不会自动记录。"));
  }
  return parts.join(zh ? "" : " ");
}

// Reuse the identity checked during redemption. Legacy invitations without a
// verification step must still confirm the destination before showing names.
export async function connectionDetails(config, signal, verified, client = createClient(config)) {
  if (!config.key) throw new Error("Missing credential");
  const me = verified ?? await client.identity(signal);
  if (!me?.subject?.id || me.management || (config.subject && me.subject.id !== config.subject) ||
    (config.spaceId && me.space_id !== config.spaceId)) throw new Error("Unverified identity");
  const scope = await assistantScope(client, signal).catch(() => null);
  return { me, scope };
}

export async function afterJoin(config, signal, verified, options) {
  try {
    const { me, scope } = await connectionDetails(config, signal, verified);
    return { scope, message: connectionSummary(me, scope, { ...options, key: config.key }) };
  } catch {
    return { scope: null, message: options.zh
      ? "暂时无法核实身份和记忆设置，请稍后查看连接状态，无需重复提交。"
      : "Identity and memory settings could not be verified. Check status later without resubmitting." };
  }
}
