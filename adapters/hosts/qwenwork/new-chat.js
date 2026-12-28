import path from "node:path";
import { promptSession } from "#everos/host-input";
import { engineSessionIdFor, mutateState, readStateDetail } from "#everos/session-store";
import {
  handoffPrompt, handoffSelection, handoffSessionActive,
  parseHandoffPrompt, parseHandoffRequest, verifiedHandoff,
} from "../../../core/tools/notice.js";

const valid = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
const workspace = cwd => typeof cwd === "string" && path.isAbsolute(cwd) && path.resolve(cwd) !== "/";
const fresh = state => !state.handoffReceipt?.launch && !state.hasEngineTurns && !state.wrote &&
  !state.recalls && !Object.keys(state.prompts ?? {}).length;
const invalid = {stop:"EverOS · 未领取。请在原项目核对账号和待接手任务。若有多项，请指定「新会话接手 task:任务ID」。"};

// QwenWork exposes a manual New task action. Never launch a scheduled task,
// send an IM or infer a desktop task from a Qwen Code session.
export async function openHandoff(input, config) {
  const request = parseHandoffRequest(input.prompt);
  const target = parseHandoffPrompt(input.prompt);
  const sid = promptSession(input);
  if (!request && !target) {
    // Flash can omit prompt_id. Only another primary user turn ends this guard.
    if (input.prompt && valid(sid) && readStateDetail(config.dataDir, sid).state.handoffReceipt?.launch) {
      mutateState(config.dataDir, sid, state => {
        const receipt = state.handoffReceipt;
        if (!receipt?.launch) return null;
        return {...state, handoffReceipt:{...receipt, launch:undefined}};
      });
    }
    return null;
  }
  if (!valid(sid) || !workspace(input.cwd) || input.attachments?.length) return invalid;
  try {
    const {state} = readStateDetail(config.dataDir, sid);
    const before = state.handoffReceipt;
    if (!before || (target && (before.project !== target.project || !fresh(state)))) return invalid;
    const id = target?.task ?? request.id;
    const selected = await verifiedHandoff(input, config, before, id);
    if (!selected) return invalid;
    const saved = mutateState(config.dataDir, sid, state => {
      const receipt = state.handoffReceipt;
      if (!handoffSessionActive(state, config, selected.project) || !handoffSelection(before, receipt, id)) return null;
      if (target && !fresh(state)) return null;
      const launch = {task:selected.task, at:Date.now()};
      if (valid(input.prompt_id)) launch.prompt = input.prompt_id;
      if (request) launch.thread = sid;
      return {...state, handoffReceipt:{...receipt, launch}};
    });
    if (!saved.written || config.isCurrent?.() === false) return invalid;
    if (target) return null;
    const message = "EverOS · 原对话未领取。请在 QwenWork 新建任务（默认 ⌘N），确认账号、项目和工作文件夹相同，在新任务中发送下面这句：\n" + handoffPrompt(selected);
    return {stop:message, additionalContext:"不要调用任何工具或在此领取。请原样向用户显示以下内容：\n" + message};
  } catch {
    return invalid;
  }
}

export async function guardHandoff(input, config, tool, args) {
  if (!/^task(?:_|$)/.test(tool) || !input.session_id) return null;
  const sid = input.session_id;
  const deny = {blockHandoff:true, deny:"EverOS · 本次交接只能在新任务中核对项目、收件人、待接手状态和持有人后领取。"};
  try {
    const receipt = readStateDetail(config.dataDir, sid).state.handoffReceipt;
    const launch = receipt?.launch;
    if (!launch) return null;
    if (launch.thread || (launch.prompt && input.prompt_id && launch.prompt !== input.prompt_id) ||
        !promptSession(input) || !workspace(input.cwd) ||
        tool !== "task" || args?.action !== "update" || args.status !== "in_progress" || args.force ||
        args.id !== launch.task || args.project_id !== receipt.project ||
        args.session !== engineSessionIdFor(config.dataDir, sid)) return deny;
    return await verifiedHandoff(input, config, receipt, launch.task) ? null : deny;
  } catch {
    return deny;
  }
}
