import path from "node:path";
import { context } from "../mcp/relay.js";
import { promptSession } from "#everos/host-input";
import { engineSessionIdFor, mutateState, readStateDetail } from "#everos/session-store";
import {
  handoffPrompt, handoffSelection, handoffSessionActive, parseHandoffPrompt, parseHandoffRequest,
  sessionNotice, verifiedHandoff,
} from "../../../core/tools/notice.js";

// WorkBuddy can wrap the user's message after one or more host reminders.
// Only accept a whole, single user query, never text quoted inside other input.
function userInstruction(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text.includes("<")) return text;
  const query = text.replace(/^(?:<system-reminder>(?:(?!<\/system-reminder>)[\s\S])*<\/system-reminder>\s*)+/i, "");
  return /^<user_query>([^<>]+)<\/user_query>$/i.exec(query)?.[1].trim() ?? "";
}

const unavailable = { stop: "EverOS · 未领取。请核对账号、项目文件夹和待接手任务。若有多项，请指定「新对话接手 task:任务ID」。" };
const trusted = input => !!promptSession(input) && /^[A-Za-z0-9_-]{1,64}$/.test(input.session_id) &&
  typeof input.cwd === "string" && path.isAbsolute(input.cwd) && path.resolve(input.cwd) !== "/";
const fresh = state => !state.handoffReceipt?.launch && !state.wrote && !state.hasEngineTurns &&
  !state.recalls && !Object.keys(state.prompts ?? {}).length;

export async function routeHandoff(input, config) {
  const text = userInstruction(input.prompt);
  const request = parseHandoffRequest(text);
  const incoming = parseHandoffPrompt(text);
  const session = input.session_id;
  if (!request && !incoming) {
    // WorkBuddy does not guarantee a prompt_id on PreToolUse. The next
    // primary prompt ends the previous turn's tool restrictions.
    if (text && trusted(input) && readStateDetail(config.dataDir, session).state.handoffReceipt?.launch) {
      mutateState(config.dataDir, session, state => state.handoffReceipt?.launch
        ? { ...state, handoffReceipt: { ...state.handoffReceipt, launch: undefined } } : null);
    }
    return null;
  }
  if (!trusted(input) || input.attachments?.length) return unavailable;
  try {
    const { state } = readStateDetail(config.dataDir, session);
    if (incoming && !fresh(state)) return { stop: "EverOS · 请新建任务并将接手提示作为首句发送。当前会话未领取。" };
    let before = state.handoffReceipt;
    // Desktop can report "/" at SessionStart and the actual folder only
    // when the user submits the first message in the new task.
    let startup;
    if (incoming && !before) {
      startup = await sessionNotice(input, { config, debug() {} });
      before = startup.handoffSnapshot;
    }
    const id = incoming ? incoming.task : request.id;
    const target = await verifiedHandoff(input, config, before, id);
    if (!target || (incoming && target.project !== incoming.project)) return unavailable;
    const saved = mutateState(config.dataDir, session, current => {
      const receipt = current.handoffReceipt;
      if (!handoffSessionActive(current, config, target.project) || (incoming && !fresh(current)) ||
          handoffSelection(before, receipt, id) !== target.task) return null;
      const launch = { task: target.task, at: Date.now(), ...(incoming ? {} : { thread: session }) };
      return { ...current, handoffReceipt: { ...receipt, launch } };
    });
    if (!saved.written || config.isCurrent?.() === false) return unavailable;
    if (incoming) return startup?.context ? { additionalContext: startup.context } : null;
    // The signed newTask share protocol can overwrite a draft and cannot
    // guarantee this local folder. Never send identifiers to a share page.
    return { stop: [
      "EverOS · 原会话未领取。请在 WorkBuddy 点「新建任务」→「选择分组」→「选择本地文件夹」，选回同一项目目录，复制下一行作为首句发送。",
      handoffPrompt(target),
    ].join("\n") };
  } catch {
    return unavailable;
  }
}

async function guardHandoff(input, config, tool, args) {
  if (!/^task(?:_|$)/.test(tool) || !input.session_id) return null;
  const receipt = readStateDetail(config.dataDir, input.session_id).state.handoffReceipt;
  const launch = receipt?.launch;
  if (!launch) return null;
  const deny = { deny: "EverOS · 只能由新任务在核对本人待接手且无人持有后领取指定任务。" };
  if (launch.thread || !trusted(input) || tool !== "task" || args?.action !== "update" ||
      args.status !== "in_progress" || args.force || args.id !== launch.task || args.project_id !== receipt.project ||
      args.session !== engineSessionIdFor(config.dataDir, input.session_id)) return deny;
  try {
    const checked = await verifiedHandoff(input, config, receipt, launch.task);
    return checked?.project === receipt.project && checked.task === launch.task ? null : deny;
  } catch {
    return deny;
  }
}

export const mcpClient = { context, guardHandoff };
