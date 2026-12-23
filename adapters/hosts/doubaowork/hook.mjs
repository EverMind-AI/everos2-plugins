// Installed next to the shared runtime. Doubao sends two events per turn and
// no transcript, so retain only an authorized prompt awaiting its matching Stop.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkpoint, liveTools } from "./trajectory.mjs";
import { parseCommand, setupRequest } from "../../../core/tools/command-input.js";
import { isTurnAuthorizedForCapture } from "../../../core/memory/compaction.js";
import { isConnected } from "#everos/configuration";
import { STATE_MAX_PROMPTS } from "../../../ports/constants.js";
import { includesCredential } from "#everos/credentials";
import { createClient, deadline } from "#everos/memory-client";
import { toEverosTurnMessages } from "../generic/generic-turn.js";
import { runHook } from "../../../ports/hook-io.js";
import { recall } from "../../../core/memory/recall.js";
import { recordingEnabled } from "../../../core/memory/session-policy.js";
import { writeTurn } from "../../../core/memory/session.js";
import { connectionKey, mutateState, readStateDetail } from "#everos/session-store";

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
  return { session_id: sid, turn_id: digest(turn), cwd: fs.realpathSync(raw.cwd), text };
}

function authorized(state, turnId, config) {
  const connKey = connectionKey(config);
  return recordingEnabled(state) && state.turnAuth?.[turnId]?.connKey === connKey && state.connKey === connKey &&
    isTurnAuthorizedForCapture(state, { turnId, connKey, captureGen: state.privacyGen ?? 0 });
}

function authorizedAtSubmit(config, sessionId, turnId) {
  const detail = readStateDetail(config.dataDir, sessionId);
  return detail.ok && authorized(detail.state, turnId, config);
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
    if (!authorized(cur, turn_id, config) || cur.prompts[turn_id]) return null;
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
  const { dataDir, memory } = config;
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
  if (!isConnected(config) || config.needsApproval || config.profileError ||
      !authorized(state, turn_id, config) || saved.connection !== digest(state.connKey) ||
      saved.generation !== (state.privacyGen ?? 0) ||
      now < saved.at || now - saved.at > maxAge || includesCredential(text)) {
    finish();
    return;
  }
  const key = "dbw-" + digest(session_id + ":" + turn_id);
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
  // writeTurn checks project membership again before opening the session.
  // Keep the same message IDs if the host retries a timed-out submission.
  const count = await writeTurn(createClient(config), {
    hostSessionId: session_id, dataDir, cwd, memory, messages, debug,
    signal: deadline(3500), expectedPrivacyGen: saved.generation, expectedConnKey: state.connKey,
  });
  if (count === messages.length) finish();
}

if (event === "UserPromptSubmit" || event === "Stop") {
  await runHook(event, async (raw, ctx) => {
    const input = normalize(raw);
    if (!input) return;
    // Leave room inside the desktop's five-second command timeout.
    ctx.config.recallTimeoutMs = Math.min(3000, ctx.config.recallTimeoutMs);
    if (event === "Stop") return capture(input, ctx);
    const result = await submit(input, ctx);
    // The desktop only accepts a blocking decision or empty output.
    const reason = result?.stop;
    if (reason) process.stdout.write(JSON.stringify({ decision: "block", reason }));
  });
}
