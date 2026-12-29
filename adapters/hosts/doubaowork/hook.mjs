// Installed next to the shared runtime. Doubao sends two events per turn and
// no transcript, so retain only an authorized prompt awaiting its matching Stop.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { checkpoint, liveTools, visibleReply } from "./trajectory.mjs";
import { parseCommand, setupRequest } from "../../../core/tools/command-input.js";
import { parseHandoffRequest, parseHandoffPrompt, handoffSessionActive, handoffPrompt, sessionNotice, verifiedHandoff } from "../../../core/tools/notice.js";
import { promptSession } from "#everos/host-input";
import { pairedTurnGuard } from "../../../core/memory/capture-policy.js";
import { isConnected } from "#everos/configuration";
import { STATE_MAX_PROMPTS } from "../../../ports/constants.js";
import { includesCredential } from "#everos/credentials";
import { deadline } from "#everos/memory-client";
import { toEverosTurnMessages } from "../generic/generic-turn.js";
import { runHook } from "../../../ports/hook-io.js";
import { recall } from "../../../core/memory/recall.js";
import { recordLive } from "../../../core/memory/recording.js";
import { mutateState, readStateDetail } from "#everos/session-store";

const digest = text => createHash("sha256").update(text).digest("hex").slice(0, 32);
const maxAge = 60 * 60 * 1000;
const event = process.argv[2];

function identifier(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && value.length <= 256 && value.trim() &&
      !/[\x00-\x1f\x7f]/.test(value)) return value;
}

function normalize(raw) {
  if (!raw || raw.hook_event_name !== event) return;
  const session = identifier(raw.session_id);
  const turn = identifier(raw.turn_id);
  const text = event === "Stop" ? raw.last_assistant_message : raw.prompt;
  if (!session || !turn || typeof text !== "string" || !text.trim() || text.length > 100000 ||
      typeof raw.cwd !== "string" || !path.isAbsolute(raw.cwd) || raw.cwd.length > 4096 ||
      raw.cwd.includes("\0") || !fs.statSync(raw.cwd, { throwIfNoEntry: false })?.isDirectory()) return;
  // Keep the desktop session namespace separate from the other adapters.
  const sid = /^[A-Za-z0-9_-]{1,55}$/.test(session) ? "dbw-" + session : "dbwh-" + digest(session);
  // Doubao can also provide an agent ID for the main agent.
  const main = raw.agent_type === "main";
  const primary = (main || !raw.agent_type) &&
    !!promptSession({ ...raw, session_id: session, agent_id: main ? undefined : raw.agent_id });
  return { session_id: sid, turn_id: digest(turn), cwd: fs.realpathSync(raw.cwd), text, primary };
}

const open = process.platform === "darwin" ? promisify(execFile) : null;
const unverified = "EverOS 未能确认唯一的待接手任务，未领取。请核对账号、项目和交接状态。多项时请发送「新会话接手 task:任务ID」。";

// Doubao has no SessionStart or model-context injection. Bootstrap the receipt
// only on the explicit command or its exact draft, never on an ordinary prompt.
export async function handleHandoff({session_id, cwd, text, primary}, ctx, run = open) {
  const request = parseHandoffRequest(text);
  const incoming = parseHandoffPrompt(text);
  if (!request && !incoming) return null;
  const {config} = ctx;
  const deny = {stop:unverified};
  if (!primary || !isConnected(config) || config.needsApproval || config.profileError ||
      config.memory === "agent_memory" || config.isCurrent?.() === false) return deny;
  try {
    const current = readStateDetail(config.dataDir, session_id);
    const previous = current.state.prompts._workspace;
    const workspace = digest(cwd);
    if (!current.ok || !handoffSessionActive(current.state, config) || (previous && previous !== workspace)) return deny;
    const input = {session_id, cwd};
    const saved = current.state.handoffReceipt;
    if (incoming && (saved?.launch || previous)) return deny;
    const {handoffSnapshot} = await sessionNotice(input, ctx);
    if (!handoffSnapshot) return deny;
    // Refresh for the next request, but never silently change a previous selection.
    const before = saved ?? handoffSnapshot;
    if (incoming && incoming.project !== before.project) return deny;
    const target = await verifiedHandoff(input, config, before, incoming ? incoming.task : request.id);
    if (!target) return deny;
    if (incoming) return null; // Only the destination may submit the draft to the model.

    const at = Date.now();
    const held = mutateState(config.dataDir, session_id, state => {
      const receipt = state.handoffReceipt;
      if (!handoffSessionActive(state, config, target.project) ||
          (state.prompts._workspace && state.prompts._workspace !== workspace) ||
          receipt?.project !== target.project || receipt.subject !== before.subject ||
          !receipt.ids.includes(target.task) || (receipt.launch && at - receipt.launch.at < 90000)) return null;
      // Keep the source marked as used even when the pending list later empties.
      return {...state, prompts:{...state.prompts, _workspace:workspace},
        handoffReceipt:{...receipt, launch:{task:target.task, at}}};
    });
    if (!held.written || config.isCurrent?.() === false) return {stop:"请检查已打开的新对话或重新核对项目，未重复打开或领取。"};
    const draft = handoffPrompt(target);
    const link = "doubaowork://flow/chat/chat_page?open_new_conversation=1&input_text=" + encodeURIComponent(draft);
    let outcome = "请手动在原项目新建豆包工作对话，粘贴以下首句。";
    if (run) {
      try {
        await run("/usr/bin/open", [link], {timeout:900});
        outcome = "已请求打开新对话并预填。若未打开，请手动在原项目新建对话并粘贴以下首句。";
      } catch { /* The same draft works even without a registered handler. */ }
    }
    return {stop:outcome + "请确认账号、项目和 EverOS 连接器后发送。原对话未领取。\n" + draft};
  } catch { return deny; }
}

function authorizedAtSubmit(config, sessionId, turnId) {
  const detail = readStateDetail(config.dataDir, sessionId);
  return detail.ok && pairedTurnGuard(detail.state, turnId, config);
}

async function submit({ session_id, turn_id, cwd, text }, ctx) {
  const { config } = ctx;
  // Only pass fields verified on the desktop. Never let a host-supplied
  // transcript_path redirect the shared reader to a user file.
  const cmd = parseCommand(text);
  if (cmd?.name === "sync") return { stop: "Doubao Work does not expose a transcript for sync. Use the linked project workspace for new turns." };
  if (!cmd && (includesCredential(text) || setupRequest(text))) return;
  const workspace = digest(cwd);
  if (!cmd) {
    // A host session can outlive a workspace switch. Never recall or write
    // through the project's old binding if the desktop reuses the session.
    const current = readStateDetail(config.dataDir, session_id);
    const previous = current.ok && current.state.prompts._workspace;
    if (previous && previous !== workspace) {
      return;
    }
  }
  const at = Date.now();
  const result = await recall({ session_id, turn_id, cwd, prompt: text }, { ...ctx, injectContext: false });
  if (cmd?.name === "off") {
    mutateState(config.dataDir, session_id, cur => ({ ...cur, prompts: { _workspace: cur.prompts._workspace } }));
  }
  if (cmd || result?.stop || !isConnected(config)) return result;
  // An old personal ZIP still uses the previous recording scope after a
  // local update. Only the new desktop registration opts into tool capture.
  const trace = process.argv[3] === "--capture-tools" && authorizedAtSubmit(config, session_id, turn_id)
    ? checkpoint(session_id, text) : undefined;
  mutateState(config.dataDir, session_id, cur => {
    if (cur.prompts._workspace && cur.prompts._workspace !== workspace) return null;
    if (!pairedTurnGuard(cur, turn_id, config) || cur.prompts[turn_id]) return null;
    const recent = Object.entries(cur.prompts)
      .filter(([id, value]) => cur.turnAuth?.[id] && at - value?.at < maxAge)
      .slice(1 - STATE_MAX_PROMPTS);
    const prompts = { _workspace: workspace, ...Object.fromEntries(recent) };
    prompts[turn_id] = { at, text, trace, generation: cur.privacyGen ?? 0, connection: digest(cur.connKey) };
    return { ...cur, prompts };
  });
  return result;
}

async function capture({ session_id, turn_id, cwd, text }, { config, debug }) {
  const { dataDir } = config;
  const { ok, state } = readStateDetail(dataDir, session_id);
  const saved = ok && state.prompts[turn_id];
  if (!saved?.text || state.prompts._workspace !== digest(cwd)) return;
  const finish = () => mutateState(dataDir, session_id, cur => {
    if (cur.prompts[turn_id]?.at !== saved.at) return null;
    const prompts = { ...cur.prompts };
    delete prompts[turn_id];
    return { ...cur, prompts };
  });
  const now = Date.now();
  const guard = pairedTurnGuard(state, turn_id, config);
  if (!isConnected(config) || config.needsApproval || config.profileError ||
      !guard || saved.connection !== digest(guard.connKey) || saved.generation !== guard.privacyGen ||
      now < saved.at || now - saved.at > maxAge || !visibleReply(text)) {
    finish();
    return;
  }
  const key = "dbw-" + digest(session_id + ":" + turn_id);
  let expected;
  const count = await recordLive({
    config, hostSessionId: session_id, turnId: turn_id, cwd, debug, signal: deadline(3500),
  }, () => {
    const tools = process.argv[3] === "--capture-tools" ? liveTools(session_id, saved, key) : [];
    if (!tools) {
      finish();
      return;
    }
    const messages = toEverosTurnMessages([
      { role: "user", id: key + "-u", content: saved.text, ts: saved.at },
      ...tools,
      { role: "assistant", id: key + "-a", content: text, ts: now },
    ], { userId: config.subject ?? "user", agentId: config.assistant, turnKey: key });
    if (messages.length !== tools.length + 2) {
      finish();
      return;
    }
    expected = messages.length;
    return { messages, turnId: turn_id };
  });
  if (expected && count === expected) finish();
}

if (event === "UserPromptSubmit" || event === "Stop") {
  await runHook(event, async (raw, ctx) => {
    const handoff = event === "UserPromptSubmit" && typeof raw?.prompt === "string" &&
      (parseHandoffRequest(raw.prompt) || parseHandoffPrompt(raw.prompt));
    const block = reason => JSON.stringify({decision:"block", reason});
    let input;
    try { input = normalize(raw); } catch { /* Workspace unavailable. */ }
    if (!input) {
      if (handoff) process.stdout.write(block(unverified));
      return;
    }
    // Leave room inside the desktop's five-second command timeout.
    ctx.config.recallTimeoutMs = Math.min(3000, ctx.config.recallTimeoutMs);
    if (event === "Stop") return capture(input, ctx);
    // The host fails open on timeout. Flush a blocking decision before its
    // deadline even when the service is slow, cancelling any late launch.
    let result;
    if (handoff) {
      const timer = setTimeout(() => {
        process.stdout.write(block(unverified), () => process.exit(0));
      }, 4000);
      try { result = await handleHandoff(input, ctx); }
      finally { clearTimeout(timer); }
    }
    result ??= await submit(input, ctx);
    // The desktop only accepts a blocking decision or empty output.
    const reason = result?.stop;
    if (reason) process.stdout.write(block(reason));
  });
}
