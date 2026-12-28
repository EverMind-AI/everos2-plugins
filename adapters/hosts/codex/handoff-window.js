import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { engineSessionIdFor, mutateState, readStateDetail } from "#everos/session-store";
import { verifiedHandoff, parseHandoffRequest, parseHandoffPrompt, handoffSessionActive, handoffPrompt } from "../../../core/tools/notice.js";

const run = promisify(execFile);
const valid = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const threadId = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

// The native App Server creates an empty persistent thread. Hand ownership
// back to the regular Codex client before starting a turn, so approvals stay
// with Codex instead of being answered or abandoned by a short-lived hook.
function createThread(cwd) {
  return new Promise((resolve, reject) => {
    const server = spawn("codex", ["app-server"], {cwd, stdio:["pipe","pipe","ignore"], windowsHide:true});
    let done = false;
    const timer = setTimeout(() => finish(), 7500);
    function finish(id) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.stdin.end();
      const stop = setTimeout(() => server.kill("SIGKILL"), 1000);
      stop.unref();
      // thread/start can return before the rollout is readable by queue.
      server.once("close", () => {
        clearTimeout(stop);
        if (threadId(id)) resolve(id);
        else reject(Error("Codex did not create a thread"));
      });
    }
    const send = (method, params, id) => server.stdin.write(JSON.stringify({id, method, params}) + "\n");
    server.on("error", () => finish());
    server.stdin.on("error", () => finish());
    server.on("exit", () => finish());
    createInterface({input:server.stdout}).on("line", line => {
      if (done) return;
      try {
        const {id, method, result, error} = JSON.parse(line);
        if (id == null) return;
        if (method || error) return finish();
        if (id === 1) {
          send("initialized", {});
          send("thread/start", {cwd, ephemeral:false}, 2);
        } else if (id === 2) {
          const thread = result?.thread;
          if (!threadId(thread?.id) || thread.ephemeral || path.resolve(thread.cwd) !== path.resolve(cwd)) return finish();
          finish(thread.id);
        }
      } catch { finish(); }
    });
    send("initialize", {clientInfo:{name:"everos_handoff",title:"EverOS",version:"1"}}, 1);
  });
}

export async function queueThread(cwd, id, prompt, exec = run) {
  const until = Date.now() + 7000;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await exec("codex", ["queue","--thread",id,"--message",prompt,"--resume"],
        {cwd, timeout:Math.max(1, until - Date.now()), maxBuffer:65536, windowsHide:true});
      return !/warn.*resume|failed to resume|could not resume/i.test(result.stderr);
    } catch (error) {
      // Only missing rollout is definitive evidence the message was not added.
      if (attempt >= 2 || until - Date.now() < 1000 ||
          !error.stderr?.includes("no rollout found for thread id " + id)) throw error;
      await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
}

const native = {
  create: createThread,
  queue: queueThread,
  async show(id) {
    if (!threadId(id)) return false;
    const link = "codex://threads/" + id;
    const [program,...args] = process.platform === "darwin" ? ["/usr/bin/open",link] :
      process.platform === "win32" ? ["rundll32.exe","url.dll,FileProtocolHandler",link] : ["xdg-open",link];
    try {
      await run(program, args, {timeout:2000, windowsHide:true});
      return true;
    } catch { return false; }
  },
};

function desktopRequest(prompt) {
  return {additionalContext:[
    "The user explicitly requested a separate Codex chat for a verified incoming handoff. Do not claim in this chat.",
    "Use mcp__codex_app__list_projects to match this exact local workspace and host. Never treat the EverOS project ID as a desktop project ID.",
    "For one unambiguous match call mcp__codex_app__create_thread once with target type project, its projectId, environment type local, and the exact prompt below. Do not fork or copy chat history.",
    "On success call mcp__codex_app__navigate_to_codex_page with the returned threadId, and report the new thread. If navigation fails, link to that thread. Never retry creation after an uncertain result.",
    "If these creation tools are unavailable or the workspace cannot be matched, give the user the one-line prompt for manual use. Do not probe through shell commands.",
    prompt,
  ].join("\n")};
}

export async function openHandoff(input, config, debug, surface, actions = native) {
  const request = parseHandoffRequest(input.prompt);
  const incoming = parseHandoffPrompt(input.prompt);
  const session = input.session_id;
  if (!request && !incoming) return null;
  const stop = message => ({stop:"EverOS · " + message});

  const invalid = () => stop("未确认唯一的待接手任务。请核对账号、项目和任务，可发送「新对话接手 task:任务ID」。");
  if (!valid(session) || !path.isAbsolute(input.cwd ?? "")) return invalid();
  const before = readStateDetail(config.dataDir, session).state.handoffReceipt;
  if (!before) return invalid();
  try {
    if (incoming) {
      if (incoming.project !== before.project || before.launch?.task === incoming.task ||
          !await verifiedHandoff(input, config, before, incoming.task)) return invalid();
      return null;
    }
    const target = await verifiedHandoff(input, config, before, request.id);
    if (!target) return invalid();
    const {project, task} = target;
    const prompt = handoffPrompt(target);
    if (surface !== "cli") return desktopRequest(prompt);

    const at = Date.now();
    const change = update => mutateState(config.dataDir, session, state => {
      const receipt = state.handoffReceipt;
      if (!handoffSessionActive(state, config, project) ||
          receipt?.project !== project || receipt.subject !== before.subject || !receipt.ids.includes(task)) return null;
      const launch = update(receipt.launch);
      return launch === false ? null : {...state,handoffReceipt:{...receipt,launch}};
    });
    const held = change(old => old && at - old.at < 90000 ? false : {task,at});
    if (!held.written) {
      const existing = held.state?.handoffReceipt?.launch;
      if (existing?.task === task && threadId(existing.thread)) {
        await actions.show(existing.thread);
        return stop("已有接手对话，未重复发送。codex resume " + existing.thread);
      }
      return stop("接手正在处理或项目状态已变化，未新建对话。");
    }
    let id;
    try {
      id = await actions.create(input.cwd);
      if (!threadId(id) || id === session) throw Error("Invalid destination");
    } catch {
      change(old => old?.at === at ? undefined : false);
      return stop("无法新建 Codex 对话。请手动打开同项目的新对话并发送以下内容。\n" + prompt);
    }
    const next = change(old => old?.at === at ? {task,at,thread:id} : false);
    if (!next.written || !(await verifiedHandoff(input, config, before, request.id))) return invalid();
    const resume = "codex resume " + id;
    let queued;
    try { queued = await actions.queue(input.cwd,id,prompt); }
    catch { return stop("对话已创建，无法确认发送结果。请先查看该对话，避免重复领取。\n" + resume + "\n" + prompt); }
    const shown = await actions.show(id);
    return stop((queued === false ? "接手指令已排队，请在新对话里继续。" : "已发送接手指令，由新对话核对并领取。") +
      (shown ? "已请求打开桌面对话。" : "可在终端打开新对话。") + "\n" + resume);
  } catch {
    debug("Could not verify or launch native Codex handoff");
    return stop("交接核对失败，原会话未领取。请检查连接后重试。");
  }
}

export async function guardHandoff(input, config, args) {
  const session = input.session_id;
  const state = readStateDetail(config.dataDir, session).state;
  const prompt = state.prompts?.[input.turn_id];
  if (parseHandoffRequest(prompt)) return {deny:"EverOS · 用户已要求新会话接手，原对话不能修改任务。"};
  const target = parseHandoffPrompt(prompt);
  if (!target) return null;
  const deny = {deny:"EverOS · 交接状态或目标不匹配，已阻止本次操作。"};
  const before = state.handoffReceipt;
  if (!before || target.project !== before.project || before.launch?.task === target.task ||
      args?.project_id !== target.project || args?.id !== target.task || args.force ||
      args.session !== engineSessionIdFor(config.dataDir, session)) return deny;
  if (args.action !== "update" || args.status !== "in_progress") return null;
  try {
    return await verifiedHandoff(input, config, before, target.task) ? null : deny;
  } catch { return deny; }
}
