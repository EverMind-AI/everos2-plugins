// The summary is a read-only view. A verified identity and permission to remember
// something are separate from the host actually capturing a conversation.
import { includesCredential } from "#everos/credentials";
import { resolvePromptLang } from "#everos/configuration";
import { assistantScope, createClient } from "#everos/memory-client";
import { effectiveProjectMode, memoryPolicy, sameIdentity, verifiedProjects, validScope } from "./connection-policy.js";

export function useChinese(config, env = process.env, locale) {
  return resolvePromptLang(config?.lang, locale, env) === "zh";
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
  key, zh = false, reused = false, joinedProject, sessionProject, hookGuide, paused = false, off = false, readiness,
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
    parts.push(say("Automatic memory is paused until settings can be checked.", "暂时无法核实设置，自动记忆已暂停。"));
  } else {
    const collab = projects.filter(p => effectiveProjectMode(scope, p) === "collab");
    if (off) {
      parts.push(say(
        "Automatic memory is off for this conversation (explicit tools remain available within session scope).",
        "本会话的自动记忆已关闭（显式工具仍可在会话范围内使用）。",
      ));
    } else if (paused) {
      parts.push(say("This conversation is paused and won't be saved.", "本次对话已暂停，不会保存。"));
    } else if (sessionProject === null) {
      parts.push(say("This chat stays personal. It is not assigned to a team project.", "当前对话归个人，不会记入团队项目。"));
    } else if (sessionProject !== undefined) {
      const policy = memoryPolicy(scope, membership, sessionProject);
      const proj = projects.find(p => p.id === sessionProject);
      const label = proj ? projectName(proj) : "";
      if (policy.mode === "collab") {
        parts.push(say(`This chat is in ${label || "its project"}.`, `当前对话属于${label || "该项目"}。`));
        if (readiness === "ready") {
          parts.push(say("Automatic saving and recall have both run in this chat.", "已确认自动保存和回忆都在本次对话中运行。"));
        } else if (!hookGuide && readiness !== "off") {
          parts.push(say("The project allows saving and recall. Both have yet to be verified together in this chat.",
            "项目允许自动保存和回忆，尚未确认两项功能都在本次对话中运行。"));
        }
      } else if (policy.mode === "readonly") {
        parts.push(say(`${label || "This project"} is in read-only mode. Automatic saving is off.`, `${label || "本项目"}当前为只读，不会自动保存对话。`));
      } else {
        parts.push(say(`Automatic memory is off for ${label || "this project"}.`, `${label || "本项目"}的自动记忆已关闭。`));
      }
    } else if (collab.length) {
      parts.push(say(
        `Collaborative memory is on for ${collab.length} project${collab.length === 1 ? "" : "s"} (adjust in Settings → Automatic memory).`,
        `已开启协作读写的项目共 ${collab.length} 个（可在「设置 → 自动记忆」按项目调整）。`,
      ));
    } else if (!projects.length) {
      parts.push(say("No team projects joined yet.", "暂未加入团队项目。"));
    } else {
      parts.push(say("No team project currently has collaborative writing enabled.", "当前没有开启协作读写的团队项目。"));
    }
    parts.push(scope.outside_projects
      ? say("Personal memory outside projects is on.", "非项目文件夹（个人记忆）已开启。")
      : say("Personal memory outside projects is off.", "非项目文件夹（个人记忆）已关闭。"));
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
  if (reason === "read_only") {
    return zh
      ? "EverOS 提示：当前项目为只读模式——助手会自动参考本项目历史与你的个人习惯，但本次对话仅留本机、不保存。如需调整，请发送「打开 EverOS 网页版」前往「设置 → 自动记忆」。"
      : "EverOS: this project is in read-only mode — your assistant references project history and personal habits, while this chat stays local and is not saved. Send \"open EverOS web\" to adjust Settings → Automatic memory.";
  }
  const message = {
    pending_approval: [
      "Your request to join this project is waiting for admin approval. This chat has not been reassigned.",
      "你的加入项目申请正在等待管理员审批，当前对话的归属没有改变。",
    ],
    outside: [
      "Personal memory outside projects is off, so this chat stays local and is not saved. Send \"open EverOS web\" to turn it on in Settings → Automatic memory.",
      "你的「非项目文件夹（个人记忆）」开关已关闭，本次对话仅留本机、不保存。如需开启，请发送「打开 EverOS 网页版」前往「设置 → 自动记忆」。",
    ],
    project_off: [
      "Automatic memory is turned off for this project, so this chat stays local with no recall or saving. Send \"open EverOS web\" to change it in Settings → Automatic memory.",
      "当前项目的自动记忆已关闭，本次对话仅留本机，不参考历史也不保存。如需开启，请发送「打开 EverOS 网页版」前往「设置 → 自动记忆」。",
    ],
    former_project: [
      "This conversation started without project write access, so it stays local and will not be saved as personal memory. If you now have access, start a new conversation.",
      "本次对话开始时没有该项目的写入权限，因此保持本地，不会存入个人记忆。如已开通权限，请新开对话。",
    ],
    check_unavailable: [
      "This EverOS service cannot verify project access. Please update the service first.",
      "当前 EverOS 服务无法核实项目权限，请先升级服务。",
    ],
    location_conflict: [
      "Project links conflict or have changed. Automatic memory is paused. Check the team and local links before starting a new chat.",
      "项目关联冲突或已变更，已暂停自动记忆。请核对团队和本机关联，再开新对话。",
    ],
    unresolved: [
      "Could not match this folder to a project. Check the linked repository or start a new conversation inside the project folder.",
      "暂时无法确认当前目录对应的项目，请核对绑定的代码仓库或在该项目目录里新开对话。",
    ],
  }[reason] ?? ["Could not verify your automatic memory settings. Check your connection and try again.",
    "暂时无法核实你的自动记忆设置，请检查连接后重试。"];
  return zh ? "EverOS 提示：" + message[1] : "EverOS: " + message[0];
}
