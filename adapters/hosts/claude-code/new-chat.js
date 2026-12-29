import {execFile} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {promisify} from "node:util";
import {literalInput, promptSession} from "#everos/host-input";
import {engineSessionIdFor, mutateState, readStateDetail} from "#everos/session-store";
import {handoffSessionActive, handoffPrompt, handoffSelection, parseHandoffPrompt, parseHandoffRequest, verifiedHandoff} from "../../../core/tools/notice.js";

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// CLI prompt arguments start a fresh interactive conversation. --desktop
// accepts no prompt, and piping to a child process would start print mode.
export async function openTerminal(cwd, prompt, binary, run = promisify(execFile)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-claude-"));
  const file = path.join(dir, "handoff.command");
  try {
    fs.writeFileSync(file, [
      "#!/bin/sh", "set -e", '/bin/rm -f "$0"', '/bin/rmdir "${0%/*}"',
      "cd " + quote(cwd),
      "exec " + quote(binary) + " " + quote(prompt), "",
    ].join("\n"), {mode:0o700, flag:"wx"});
    await run("/usr/bin/open", ["-a", "Terminal", file], {timeout:4000});
    return true;
  } catch (error) {
    fs.rmSync(dir, {recursive:true, force:true});
    if (error.killed) throw error;
    return false;
  }
}

function launchCli(cwd, prompt) {
  if (process.platform !== "darwin" || process.env.SSH_CONNECTION || process.env.CLAUDE_CONFIG_DIR) return false;
  for (const binary of [path.join(os.homedir(), ".local/bin/claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]) {
    try { fs.accessSync(binary, fs.constants.X_OK); } catch { continue; }
    return openTerminal(cwd, prompt, binary);
  }
  return false;
}

export async function openHandoff(input, config, launch = launchCli) {
  const pasted = /^<pasted_content id="([a-zA-Z0-9_-]+)">\r?\n([^<>]+?)\r?\n<\/pasted_content id="\1">$/;
  const text = literalInput(String(input.prompt ?? "").trim().replace(pasted, "$2"));
  const request = parseHandoffRequest(text);
  const target = parseHandoffPrompt(text);
  if (!request && !target) return null;
  const sid = promptSession(input);
  const invalid = {stop:"EverOS · 无法核对项目、本人身份或唯一待接手任务。未领取。请核对账号、项目及任务 ID。"};
  if (!sid || !/^[a-zA-Z0-9_-]{1,64}$/.test(sid) || typeof input.cwd !== "string" ||
      !path.isAbsolute(input.cwd) || input.attachments?.length) return invalid;
  const before = readStateDetail(config.dataDir, sid).state.handoffReceipt;
  const promptId = input.prompt_id;
  if (target && (target.project !== before?.project || !/^[a-zA-Z0-9_-]{1,64}$/.test(promptId ?? "") ||
      before.launch?.thread === sid)) return invalid;
  try {
    const id = target?.task ?? request.id;
    const selected = await verifiedHandoff(input, config, before, id);
    if (!selected) return invalid;
    const at = Date.now();
    const reservation = mutateState(config.dataDir, sid, state => {
      const receipt = state.handoffReceipt;
      if (!handoffSessionActive(state, config, selected.project) ||
          !handoffSelection(before, receipt, id)) return null;
      if (target && receipt.launch?.thread === sid) return null;
      if (!target && receipt.launch?.task === selected.task && at - receipt.launch.at < 90000) return null;
      // The source stops before a model runs. Keep its session ID so even
      // pasting the proposed first turn back here cannot authorize a claim.
      const launch = {task:selected.task, at, prompt:promptId, ...(target ? {} : {thread:sid})};
      return {...state, handoffReceipt:{...receipt, launch}};
    });
    if (!reservation.written) return {stop:"EverOS · 请求正在处理或项目已变化。未重复新建，未领取。"};
    if (config.isCurrent?.() === false) return invalid;
    if (target) return null;
    const prompt = handoffPrompt(selected);
    if (await launch(input.cwd, prompt)) {
      return {stop:"EverOS · 已请求 Terminal 在同目录启动独立的 Claude Code 会话。请到新终端查看接手结果，原会话未领取。"};
    }
    mutateState(config.dataDir, sid, state => {
      const receipt = state.handoffReceipt;
      if (receipt?.launch?.at !== at || receipt.launch.thread !== sid) return null;
      return {...state, handoffReceipt:{...receipt, launch:{...receipt.launch, at:0}}};
    });
    return {stop:"EverOS · 原会话未领取。请在同项目目录的新终端运行以下命令，或在 Claude Code 侧栏点 New session，选同一目录并发送引号内的首句。\nclaude " + quote(prompt)};
  } catch {
    return {stop:"EverOS · 未能确认接手请求结果。请先检查连接和新终端，避免重复操作。"};
  }
}

// PreToolUse receives prompt_id separately from model-controlled arguments.
export async function guardHandoff(input, config, tool, args) {
  if (!/^task(?:_|$)/.test(tool) || !input.session_id) return null;
  const sid = input.session_id;
  const receipt = readStateDetail(config.dataDir, sid).state.handoffReceipt;
  const launch = receipt?.launch;
  if (!launch?.prompt || (input.prompt_id && input.prompt_id !== launch.prompt)) return null;
  const deny = {deny:"EverOS · 仅允许本会话在核对项目、收件人、待接手状态和持有人后领取指定任务。"};
  if (launch.thread === sid || !input.prompt_id || !promptSession(input) || !path.isAbsolute(input.cwd ?? "") ||
      tool !== "task" || args?.action !== "update" || args.status !== "in_progress" || args.force ||
      args.session !== engineSessionIdFor(config.dataDir, sid) ||
      args.id !== launch.task || args.project_id !== receipt.project) return deny;
  try {
    return await verifiedHandoff(input, config, receipt, launch.task) ? null : deny;
  } catch { return deny; }
}
