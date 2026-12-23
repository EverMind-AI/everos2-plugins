// The summary is a read-only view. A verified identity and permission to remember
// something are separate from the host actually capturing a conversation.
import { includesCredential } from "#everos/credentials";
import { assistantScope, createClient } from "#everos/memory-client";
import { sameIdentity, verifiedProjects, writable, validScope } from "./connection-policy.js";

export function useChinese(config, env = process.env) {
  return config.lang === "zh" || (config.lang !== "en" && /^zh(?:[-_.]|$)/i.test(env.LC_ALL || env.LC_MESSAGES || env.LANG || ""));
}

// Only the host can report an explicit refusal. A timeout or an interrupted
// interaction must not be described as a decision by the person.
export function incompleteChoice(answer, zh) {
  const status = answer === "cancel" ? "cancelled" :
    ["busy", "timed_out", "unsupported"].includes(answer) ? answer : "unanswered";
  const words = {
    cancelled: ["Cancelled.", "已取消。"],
    busy: ["Another choice is still open.", "还有一项选择未完成。"],
    timed_out: ["The time to choose expired.", "选择已超时。"],
    unsupported: ["A private choice is unavailable here.", "这里暂时无法提供本人选择。"],
    unanswered: ["No choice was confirmed.", "还没有确认选择。"],
  };
  return { ok: false, data: { status, submitted: false },
    message: zh ? words[status][1] + "未提交，原设置不变。" : words[status][0] + " Nothing was submitted or changed." };
}

// Never use an ID as a display name, including an ID returned as its own name.
export function displayName(row, key) {
  const value = typeof row?.name === "string" ? row.name.trim() : "";
  if (!value || value === row.id || value.length > 80 || includesCredential(value) ||
    (key && value.includes(key)) || /[\p{Cc}\p{Cf}<>"“”「」]|[a-f0-9-]{24,}/iu.test(value)) return "";
  return value;
}

export function connectionSummary(me, scope, {
  key, zh = false, reused = false, joinedProject, sessionProject, hookGuide, paused = false,
} = {}) {
  const say = (en, cn) => zh ? cn : en;
  if (!sameIdentity({}, me)) return say("EverOS: identity unverified. Check your connection.", "暂时无法核实身份，请检查 EverOS 连接。");
  const name = displayName(me?.subject, key);
  const who = name ? say(` as “${name}”`, `，当前身份为「${name}」`) : "";
  const parts = [say(`EverOS: ${reused ? "already connected" : "connected"}${who}.`, `${reused ? "已在使用" : "已连接"} EverOS${who}。`)];
  const membership = verifiedProjects(me);
  const projects = membership?.filter(p => !p.archived_at) ?? [];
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
  if (!validScope(scope) || !membership) {
    parts.push(say("Automatic memory is paused until the settings can be checked.", "暂时无法核实设置，自动记忆已暂停。"));
  } else {
    const permitted = scope.project_ids === null ? null : new Set(scope.project_ids);
    const allowed = projects.filter(p => writable(p) && (!permitted || permitted.has(p.id)));
    if (paused) {
      parts.push(say("This conversation is not being recorded automatically.", "这段对话不会自动记录。"));
    } else if (sessionProject === null) {
      parts.push(say("This conversation is outside projects.", "本次对话不属于任何项目。"));
    } else if (sessionProject !== undefined) {
      const matching = allowed.find(p => p.id === sessionProject);
      parts.push(matching
        ? say(`This conversation can use memory in ${projectName(matching) || "its project"}.`, `本次对话允许使用${projectName(matching) || "当前项目"}的记忆。`)
        : say("Automatic memory is paused for this project.", "当前项目未获自动记忆权限，已暂停记录。"));
    }
    if (scope.project_ids === null) {
      parts.push(say("New chats in a linked repository or folder can be recorded in the matching project when you can edit it, including projects you join later.", "在项目关联的仓库或目录里新开的对话，可自动记录到你能编辑的对应项目，包括以后加入的项目。"));
    } else if (!allowed.length) {
      parts.push(say("No project is currently eligible for automatic memory.", "当前没有已获自动记忆权限的项目。"));
    } else if (sessionProject === undefined || paused) {
      const labels = allowed.map(projectName);
      const names = labels.length <= 3 && labels.every(Boolean) && new Set(labels).size === labels.length
        ? labels.join(say(", ", "、")) : say(`${allowed.length} approved projects`, `${allowed.length} 个已授权项目`);
      parts.push(say(`Project memory is limited to conversations matching ${names}.`, `项目记忆仅适用于匹配${names}的对话。`));
    }
    if (scope.project_ids !== null) {
      parts.push(say("This connection retains its previous project limits. Changing them affects all assistants using this credential.", "这条连接仍沿用原有项目范围。变更会影响共用这份凭据的所有助手。"));
    }
    parts.push(scope.outside_projects
      ? say("Personal memory outside projects is allowed.", "已允许项目外个人记忆。")
      : say("Personal memory outside projects is off.", "项目外的对话不会自动记录。"));
  }
  if (hookGuide) parts.push(hookGuide);
  return parts.join(zh ? "" : " ");
}

// Reuse the identity checked during redemption. Legacy invitations without a
// verification step must still confirm the destination before showing names.
export async function connectionDetails(config, signal, verified, client = createClient(config)) {
  if (!config.key) throw new Error("Missing credential");
  const me = verified ?? await client.identity(signal);
  if (!sameIdentity(config, me)) throw new Error("Unverified identity");
  const scope = await assistantScope(client, signal).catch(() => null);
  return { me, scope };
}

export async function afterJoin(config, signal, verified, options) {
  try {
    const { me, scope } = await connectionDetails(config, signal, verified);
    return { verified: true, scope, message: connectionSummary(me, scope, { ...options, key: config.key }) };
  } catch {
    return { verified: false, scope: null, message: options.zh
      ? "暂时无法核实身份和记忆设置，请稍后查看连接状态，无需重复提交。"
      : "Identity and memory settings could not be verified. Check status later without resubmitting." };
  }
}

export function pauseMessage(reason, zh) {
  const message = {
    pending_approval: [
      "Your project request is awaiting approval. Continue here after approval. Only new messages can be recorded once write access is verified.",
      "\u9879\u76ee\u7533\u8bf7\u6b63\u5728\u7b49\u5f85\u5ba1\u6279\u3002\u901a\u8fc7\u540e\u53ef\u4ee5\u5728\u672c\u6b21\u5bf9\u8bdd\u7ee7\u7eed\uff0c\u6838\u5b9e\u5199\u6743\u9650\u540e\u53ea\u8bb0\u5f55\u65b0\u6d88\u606f\u3002",
    ],
    outside: [
      "This conversation is outside projects. Personal memory is off. To work in a project, start a new conversation in its linked folder.",
      "本次对话没有关联项目，项目外个人记忆未开启。要记录项目工作，请在该项目绑定的目录里开始新对话。",
    ],
    excluded: [
      "This project is outside your previous recording settings. Review this connection to include current and future projects you can edit. Other assistants using the same credential are affected too.",
      "此项目超出了这条连接原有的记录范围。你可以在连接设置中确认改用新规则，覆盖现在及以后能编辑的项目。共用同一凭据的助手也会受影响。",
    ],
    former_project: [
      "This conversation started without project write access. It will not be saved as personal memory. Once you have write access, start a new conversation in the project folder.",
      "这段对话开始时你没有项目写权限，内容不会存入个人记忆。取得写权限后，请在项目目录里新开对话。",
    ],
    check_unavailable: [
      "This service cannot check previous project access. Update the EverOS service before recording here.",
      "当前服务无法核实原项目权限，请先升级 EverOS 服务。",
    ],
    read_only: [
      "Write access to this project could not be verified. Check your project role.",
      "未能核实你在本项目有写权限，请检查项目角色。",
    ],
    unresolved: [
      "The project could not be determined. Check the linked repository or folder. If you just upgraded, start a new conversation there.",
      "无法确定本次对话属于哪个项目，请核对绑定的仓库或目录。如果刚升级插件，请在那里新开对话。",
    ],
  }[reason] ?? ["Could not verify the current settings. Check the connection and try again.",
    "暂时无法核实当前设置，请检查连接后重试。"];
  return zh ? "EverOS 已暂停自动召回和记录。" + message[1] : "EverOS: automatic recall and capture are paused. " + message[0];
}
