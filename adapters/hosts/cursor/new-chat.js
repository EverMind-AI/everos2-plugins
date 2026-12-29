import { isAbsolute } from "node:path";
import { promptSession } from "#everos/host-input";
import { engineSessionIdFor, mutateState, readStateDetail } from "#everos/session-store";
import {
  handoffSessionActive, handoffPrompt, handoffSelection, parseHandoffPrompt, parseHandoffRequest, verifiedHandoff,
} from "../../../core/tools/notice.js";

function trustedChat(input) {
  const session = promptSession(input);
  return session && session === input.conversation_id && isAbsolute(input.explicit_cwd ?? "") &&
    !(input.workspace_roots?.length > 1);
}

const unavailable = {
  stop: "EverOS · 未领取。请检查账号和项目，等待会话初始化完成后重试。若有多项待接手，请指定「新对话接手 task:任务ID」。",
};

const fresh = state => !state.handoffReceipt?.launch && !state.prompts?._lastPrompt &&
  !state.wrote && !state.hasEngineTurns;

// Cursor's prompt link can reuse a chat. Require a fresh conversation before
// admitting its text, and consume the source command before model submission.
export async function routeHandoff(input, config) {
  const request = parseHandoffRequest(input.prompt);
  const target = parseHandoffPrompt(input.prompt);
  if (!request && !target) return null;
  if (!trustedChat(input)) return unavailable;
  const sid = input.session_id;
  const { state } = readStateDetail(config.dataDir, sid);
  const before = state.handoffReceipt;
  if (target && !fresh(state)) {
    return { stop: "EverOS · 请先在同一项目中选择 New Chat，再把接手提示作为首句发送。当前会话未领取。" };
  }
  try {
    const task = target ? target.task : request.id;
    const verified = await verifiedHandoff(input, config, before, task);
    if (!verified || (target && verified.project !== target.project)) return unavailable;
    const saved = mutateState(config.dataDir, sid, current => {
      const receipt = current.handoffReceipt;
      if (!handoffSessionActive(current, config, verified.project) ||
          handoffSelection(before, receipt, task) !== verified.task) return null;
      if (target) {
        // Reserve the first turn under the session lock. The tool guard reads
        // this same Cursor prompt even if the subsequent recall is interrupted.
        if (!fresh(current)) return null;
        return { ...current, prompts: { ...current.prompts, _lastPrompt: input.prompt.trim() } };
      }
      return { ...current, handoffReceipt: { ...receipt, launch: { task: verified.task, at: Date.now() } } };
    });
    if (!saved.written || config.isCurrent?.() === false) return unavailable;
    if (target) return null;
    const prompt = handoffPrompt(verified);
    const link = new URL("cursor://anysphere.cursor-deeplink/prompt");
    link.searchParams.set("text", prompt);
    return { stop: [
      "EverOS · 原会话未领取。请先在同一项目窗口选择 New Chat，再用下方链接预填。确认仍在新对话后发送。",
      link.href,
      "若链接不可用或跳到旧对话，请在新对话粘贴以下首句。CLI 请在同目录的新终端启动 agent 后粘贴。",
      prompt,
    ].join("\n") };
  } catch {
    return unavailable;
  }
}

// Cursor sends tool arguments separately from the user's original prompt.
export async function guardHandoff(input, config, tool) {
  if (!/^task(?:_|$)/.test(tool)) return null;
  const sid = input.session_id;
  const { state } = readStateDetail(config.dataDir, sid);
  const args = input.tool_input;
  const target = parseHandoffPrompt(state.prompts?._lastPrompt);
  const before = state.handoffReceipt;
  const deny = { deny: "EverOS · 仅允许新对话核实本人待接手且无人持有的指定任务后领取。" };
  if (before?.launch && before.launch.task === args?.id && args.status === "in_progress") return deny;
  if (!target) return null;
  if (!trustedChat(input) || before?.launch || tool !== "task" || args?.action !== "update" ||
      args.id !== target.task || args.project_id !== target.project || args.force ||
      args.status !== "in_progress" || args.session !== engineSessionIdFor(config.dataDir, sid)) return deny;
  try {
    const verified = await verifiedHandoff(input, config, before, target.task);
    return verified?.project === target.project ? null : deny;
  } catch {
    return deny;
  }
}
