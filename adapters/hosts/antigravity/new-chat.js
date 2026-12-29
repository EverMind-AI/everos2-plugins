import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { engineSessionIdFor, mutateState, readStateDetail } from "#everos/session-store";
import { handoffSessionActive, handoffPrompt, handoffSelection, parseHandoffPrompt, parseHandoffRequest, verifiedHandoff } from "../../../core/tools/notice.js";

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// Agy 1.6.4 snapshots tools before SessionStart when started with -i.
// Use the interactive CLI's own terminal. Submit once after fresh MCP
// schemas and an editor echo, then leave all further input to the user.
const interactive = String.raw`
set text $env(EVEROS_HANDOFF_TEXT)
set binary $env(EVEROS_AGY_BINARY)
unset env(EVEROS_HANDOFF_TEXT) env(EVEROS_AGY_BINARY)
set tail [string range $text end-3 end]
set start [clock seconds]
set phase waiting
set header 0
set editor 0
set prefix 0
proc stamp {path} {
  if {[catch {file stat $path s}] || $s(size) == 0} {return {}}
  return [list $s(mtime) $s(ino)]
}
foreach name {board read task} {
  set path [file join $env(HOME) .gemini antigravity-cli mcp everos_everos $name.json]
  set before($path) [stamp $path]
}
spawn -noecho $binary --no-server
proc resize {} {
  global spawn_out
  catch {stty rows [stty rows] columns [stty columns] < $spawn_out(slave,name)}
}
trap resize WINCH
resize

proc check {} {
  global phase header editor start before spawn_id text
  if {$phase ne "waiting"} {return}
  if {[clock seconds] - $start >= 15} {
    set phase manual
    send_user -- "\r\nEverOS · 未能确认工具和输入框就绪。请检查 /mcp 后在这里发送：\r\n$text\r\n"
    return
  }
  if {$header && $editor} {
    foreach path [array names before] {
      set now [stamp $path]
      if {$now eq {} || $now eq $before($path) || [lindex $now 0] < $start} {
        after 150 check
        return
      }
    }
    set phase pasted
    send -raw -- "\033\[200~[set text]\033\[201~"
    after 1500 {set phase manual}
    return
  }
  after 150 check
}
after 100 check

# Forward terminal replies. Any user input leaves the editor entirely to them.
interact {
  -nobuffer -re {\x1b\[[0-9;?=>]*[cRnu]|\x1b\]1[01];rgb:[0-9a-fA-F/]+(\x07|\x1b\\)} {}
  -nobuffer -re "." {set phase manual; return}
  -o
  -nobuffer -ex "Antigravity CLI" {set header 1}
  -nobuffer -ex "? for shortcuts" {set editor 1}
  -nobuffer -ex "task:" {if {$phase eq "pasted"} {set prefix 1}}
  -nobuffer -ex $tail {
    if {$phase eq "pasted" && $prefix} {
      set phase manual
      send -- "\r"
      return
    }
  }
  eof {exit}
}
interact
`;

// LaunchServices accepts a document, not argv for an interactive terminal.
// No shell startup files or credentials are copied into this private launcher.
export async function openTerminal(cwd, prompt, binary, run = promisify(execFile), env = process.env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "everos-agy-"));
  const file = path.join(dir, "handoff.command");
  try {
    const config = env.EVEROS_AUTH__CLIENT_CONFIG;
    const settings = [];
    if (config && path.isAbsolute(config)) settings.push("export EVEROS_AUTH__CLIENT_CONFIG=" + quote(config));
    if (env.EVEROS_PROFILE) settings.push("export EVEROS_PROFILE=" + quote(env.EVEROS_PROFILE));
    fs.writeFileSync(file, [
      "#!/bin/sh",
      'set -e',
      '/bin/rm -f "$0"',
      '/bin/rmdir "${0%/*}"',
      "cd " + quote(cwd),
      ...settings,
      "export EVEROS_HANDOFF_TEXT=" + quote(prompt),
      "export EVEROS_AGY_BINARY=" + quote(binary),
      "exec /usr/bin/expect -N -n -c " + quote(interactive) + " /dev/null",
      "",
    ].join("\n"), {mode:0o700, flag:"wx"});
    await run("/usr/bin/open", ["-a","Terminal",file], {timeout:4000});
    return true;
  } catch (error) {
    fs.rmSync(dir,{recursive:true,force:true});
    if (error.killed) throw error; // opening may already have succeeded
    return false;
  }
}

function launchCli(cwd, prompt) {
  if (process.platform !== "darwin") return false;
  const binary = path.join(os.homedir(), ".local/bin/agy");
  try {
    fs.accessSync(binary, fs.constants.X_OK);
    fs.accessSync("/usr/bin/expect", fs.constants.X_OK);
  } catch { return false; }
  return openTerminal(cwd, prompt, binary);
}

export async function openHandoff(input, config, launch = launchCli) {
  const request = parseHandoffRequest(input.prompt);
  const incoming = parseHandoffPrompt(input.prompt);
  if (!request && !incoming) return null;
  const sid = input.session_id;
  const cwd = input.explicit_cwd;
  const invalid = {stop:"EverOS · 无法确认当前项目和唯一待接手任务，原会话未领取。请核对账号和项目后发送「新对话接手 task:任务ID」。"};
  if (!sid || ["unknown","default"].includes(sid) || input._identityUnresolved || input.workspacePaths?.length > 1 ||
      (input.rootConversationId && input.rootConversationId !== sid) || !path.isAbsolute(cwd ?? "")) return invalid;
  const {handoffReceipt:before, transcriptPath} = readStateDetail(config.dataDir, sid).state;
  const reply = message => ({additionalContext:"For this turn only, do not claim here or call any tools. Relay this guidance to the user verbatim:\n" + message});
  try {
    if (incoming) {
      if (before?.project !== incoming.project || before.launch?.task === incoming.task ||
          !await verifiedHandoff(input, config, before, incoming.task)) return invalid;
      return {additionalContext:[
        "This is a fresh handoff. Check the board and task details before claiming. Never use force.",
        "Antigravity can load the everos_everos MCP tools lazily. If board, read and task are not eager tools, check the host's MCP catalog and use call_mcp_tool with ServerName everos_everos and the matching ToolName.",
        "In Agy CLI the tool schemas are in ~/.gemini/antigravity-cli/mcp/everos_everos/{board,read,task}.json. Inspect the schema before use. If the server cannot be reached, stop without claiming. Tell the user to check /mcp and reply 「就在这里接手」 in this new conversation when the tools are ready. Never use shell commands to perform the claim.",
      ].join(" ")};
    }
    const target = await verifiedHandoff(input, config, before, request.id);
    if (!target) return invalid;
    const prompt = handoffPrompt(target);
    const matches = profile => ["transcript.jsonl", "transcript_full.jsonl"].some(file =>
      (input.transcript_path || transcriptPath) ===
        path.join(os.homedir(), ".gemini", profile, "brain", sid, ".system_generated/logs", file));
    const manual = "请在同项目的 Agent 侧栏顶部新建对话，发送以下首句。\n" + prompt;
    if (matches("antigravity-ide") || matches("antigravity")) return reply(manual);
    const command = "请在同项目目录的新终端运行 agy --no-server，等 /mcp 显示 EverOS 已就绪后发送以下首句。\n" + prompt;
    if (!matches("antigravity-cli")) return reply(command + "\n使用 IDE 时，" + manual);

    const at = Date.now();
    const reserve = mutateState(config.dataDir, sid, state => {
      const receipt = state.handoffReceipt;
      if (!handoffSessionActive(state, config, target.project) ||
          !handoffSelection(before, receipt, request.id) ||
          (receipt.launch?.task === target.task && at - receipt.launch.at < 90000)) return null;
      return {...state,handoffReceipt:{...receipt, launch:{task:target.task,at}}};
    });
    if (!reserve.written) return reply("接手请求正在处理或项目已变化，未重复新建。请先检查新终端。");
    if (config.isCurrent?.() === false) return invalid;
    if (await launch(cwd, prompt)) {
      return reply("已请求 Terminal 在同目录启动独立的 Agy 对话，请到新终端查看核对和接手结果。原会话未领取。");
    }
    mutateState(config.dataDir, sid, state => state.handoffReceipt?.launch?.at === at
      ? {...state,handoffReceipt:{...state.handoffReceipt,launch:undefined}} : null);
    return reply(command);
  } catch {
    return {stop:"EverOS · 无法确认接手请求结果。原会话未领取，请检查连接和新终端后再试。"};
  }
}

// lastUserInput is supplied by the host separately from model-generated MCP arguments.
export async function guardHandoff(input, config, tool) {
  if (!/^task(?:_|$)/.test(tool)) return null;
  if (parseHandoffRequest(input.prompt)) {
    return {deny:"EverOS · 用户选择了新会话接手，原会话不能领取或修改任务。"};
  }
  const target = parseHandoffPrompt(input.prompt);
  if (!target) return null;
  const deny = {deny:"EverOS · 仅允许新会话在核对项目、本人收件人、待接手状态及无持有人后领取指定任务。"};
  const args = input.tool_input;
  const sid = input.session_id;
  if (!sid || !input.explicit_cwd || tool !== "task" || args?.action !== "update" ||
      args.status !== "in_progress" || args.force || args.session !== engineSessionIdFor(config.dataDir,sid)) return deny;
  const before = readStateDetail(config.dataDir,sid).state.handoffReceipt;
  if (!before || args.project_id !== before.project || args.project_id !== target.project ||
      args.id !== target.task || before.launch?.task === target.task) return deny;
  try {
    return (await verifiedHandoff(input, config, before, args.id)) ? null : deny;
  } catch { return deny; }
}
