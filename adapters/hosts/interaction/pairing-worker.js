import { withJoinLock } from "#everos/profiles";
import { validReviewLink } from "#everos/input-format";
import { postConfirmation, serveNavigation } from "#everos/loopback";
// Browser consent for this installation. Only the public challenge is shared.
// The verifier and the resulting key never enter the tool response or argv.
import { pairingPath as fileFor, removePairing } from "#everos/application-store";
import { loadPairing as readPairing, savePairing as save } from "#everos/pairing-store";
import { prepareClaim, browserStatus, closedClaim } from "../../../core/onboarding/browser-claim.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AGENT_NAME } from "../../../ports/constants.js";
import { isLoopback, loadConfig, fixedProfile as fixed } from "#everos/configuration";
import { restoreBinding } from "#everos/target";
import { digest as hash, baseline } from "../../../core/onboarding/pending-join.js";
import { checkPairing } from "../../../core/onboarding/claim-credential.js";
import { useChinese } from "../../../core/connection/connection-summary.js";

const claimIntervalMs = 1300;

function running(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function launch(file, state, env) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--resume", ...(state.independent ? ["--independent"] : [])],
    { stdio: ["pipe", "ignore", "ignore"], detached: true, env, windowsHide: true });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.unref();
  state.pid = child.pid;
  try { save(file, state); }
  finally { child.stdin.end(); }
}

// The detached review worker keeps the invitation in memory. Superseding
// the request or changing the selected profile invalidates its confirmation.
export function reviewMarker(cfg) {
  const file = fileFor(cfg);
  const id = baseline(cfg);
  const mine = (review, checkTime = true) => {
    const state = readPairing(file);
    return state.baseline === id && state.review === review && state.pid === process.pid && (!checkTime || state.until > Date.now());
  };
  return {
    baseline: id,
    start: (review, until, reply) => save(file, { review, until, reply, baseline: id, pid: process.pid }),
    active: review => mine(review) && cfg.isCurrent(),
    clear: review => { if (mine(review, false)) removePairing(file); },
  };
}

// Host input only. The marker identifies one waiting worker, not an
// invitation. Never interpret text inside a quote, tool call or paste.
export async function projectReply(config, session, text, allowed) {
  if (!config.key || !config.clientConfig || !config.profile || !session) return null;
  const state = readPairing(fileFor(config));
  const reply = state.reply;
  if (!reply || reply.session !== hash(session) || !Number.isInteger(reply.port) ||
      reply.port < 1 || reply.port > 65535 || !/^[a-f0-9]{64}$/.test(state.review) ||
      !["确认加入", "提交申请", "Confirm join", "Request access"].includes(reply.label)) return null;
  const input = typeof text === "string" ? text.trim() : "";
  const zh = reply.label === "确认加入" || reply.label === "提交申请";
  const approve = input === reply.label;
  const cancel = input === (zh ? "取消" : "Cancel");
  const accepted = approve && allowed && state.until > Date.now() && state.baseline === baseline(config);
  const cancelled = zh ? "已取消，未提交。" : "Cancelled. Nothing was submitted.";
  try {
    // A different next message cancels silently, then follows its own
    // normal path. No user text is sent to the local worker.
    const result = await postConfirmation(reply.port, { challenge: state.review, accept: accepted }, accepted ? 13000 : 1000);
    if (accepted && typeof result?.message === "string" && result.message) return result.message;
  } catch { /* A lost reply must never retry the application. */ }
  if (accepted) return zh ? "申请结果未核实，请查看项目状态，不要重复提交。" :
    "Could not verify the result. Check project access before retrying.";
  return cancel || approve ? cancelled : null;
}

// Never expose the verifier, challenge, raw server errors or an invitation.
function selections(config, env) {
  const choices = [config];
  if (config.independent || fixed(env)) return choices;
  try {
    const extra = loadConfig(env, { independent: true, readOnly: true });
    if (extra.globalFile === config.globalFile && fileFor(extra) !== fileFor(config)) choices.push(extra);
  } catch { /* An explicit local override cannot be paired independently. */ }
  return choices;
}

// Leave time to read the consent page. Only observe the original local worker.
// Its lifetime and the administrator's decision are independent of this wait.
const confirmationWindowMs = 20000;
export async function waitForPairing(config, env, origin, signal) {
  if (!origin || !config.clientConfig || !config.profile) return false;
  for (const cfg of selections(config, env)) {
    const file = fileFor(cfg);
    const start = readPairing(file);
    if (!start.verifier || start.origin !== origin || start.baseline !== baseline(cfg) ||
        !(start.until > Date.now()) || !running(start.pid)) continue;
    const until = Math.min(start.until, Date.now() + confirmationWindowMs);
    while (Date.now() < until && !signal?.aborted) {
      await new Promise(resolve => setTimeout(resolve, 100));
      const now = readPairing(file);
      if (now.verifier !== start.verifier || now.pid !== start.pid || !running(start.pid)) return true;
    }
    break;
  }
  return false;
}

export function pairingStatus(config, env = process.env) {
  if (!config.clientConfig || !config.profile) return null;
  return selections(config, env).map(cfg => statusFor(cfg, env)).find(Boolean) ?? null;
}
function statusFor(config, env) {
  const state = readPairing(fileFor(config));
  return browserStatus(config, state, Boolean(state.review && running(state.pid)), env);
}

export function cancelPairing(config, env) {
  for (const cfg of selections(config, env)) {
    const file = fileFor(cfg);
    if (readPairing(file).baseline === baseline(cfg)) removePairing(file);
  }
}

export function resumePairing(env = process.env) {
  for (const cfg of selections(loadConfig(env, { readOnly: true }), env)) {
    const file = fileFor(cfg);
    const state = readPairing(file);
    if (state.verifier && state.until > Date.now() && baseline(cfg) === state.baseline && !running(state.pid)) launch(file, state, env);
  }
}

export function presentPairing(request, code, config, env, expected, auth) {
  const file = fileFor(config);
  const state = prepareClaim(request, code, config, env, expected, auth, readPairing(file));
  if (!state) return { ok: false, message: "Check this service before trying again." };
  if (state.blocked) return { ok: false, message: state.blocked, issue:state.issue, console_url:state.console_url };
  if (state.origin !== expected.origin) {
    return { ok: false, message: "Return to the original conversation to check the pending connection. Do not resubmit." };
  }
  if (!running(state.pid)) launch(file, state, env);
  const challenge = hash(state.verifier);
  const match = challenge.slice(0, 8).toUpperCase();
  const url = request.url(AGENT_NAME, challenge, auth === "verified" && !fixed(env));
  const check = match.slice(0, 4) + " " + match.slice(4);
  // The calling host can present a short-lived action for its own claim.
  // Do not accept a destination or a session id from tool arguments.
  const navigation = async () => {
    if (!state.origin || env.SSH_CONNECTION ||
        env.SSH_CLIENT || env.SSH_TTY || env.CI || env.CODESPACES || env.CLAUDE_CODE_REMOTE) return null;
    const dest = new URL(url);
    const local = isLoopback(url);
    if (dest.username || dest.password || dest.search ||
        !(dest.protocol === "https:" || (local && dest.protocol === "http:")) ||
        !validReviewLink(dest, false, AGENT_NAME, local)) return null;
    return serveNavigation(dest.href, () => {
      const live = readPairing(file);
      return live.origin === state.origin && live.verifier === state.verifier &&
        live.until === state.until && live.until > Date.now() && running(live.pid) &&
        live.baseline === state.baseline && config.isCurrent() &&
        restoreBinding(config, live, env)?.server === request.target;
    });
  };
  return { ok: true, pending: true, navigation, check, data: { status: "awaiting_confirmation", target_verified: false, submitted: false }, reviewUrl: url,
    message: useChinese(config, env)
      ? "请在 EverOS 页面确认连接。请核对账号、目标和核对码 " + check + "，无需输入或转发。"
      : "Confirm the connection in EverOS. Check the account and destination, then compare " + check + ". Do not enter or share it." };
}

async function watch() {
  const independent = process.argv.includes("--independent");
  const current = () => loadConfig(process.env, { independent, readOnly: true });
  const cfg = current();
  const file = fileFor(cfg);
  const state = readPairing(file);
  const binding = restoreBinding(cfg, state);
  if (!binding) return;
  const mine = () => {
    const saved = readPairing(file);
    const now = current();
    return saved.pid === process.pid && saved.verifier === state.verifier && state.baseline === baseline(now)
      && restoreBinding(now, state)?.server === binding.server && restoreBinding(now, saved)?.server === binding.server;
  };
  if (!state.verifier || !mine()) return;
  // Keep the local conversation digest for the one-time welcome after approval.
  const row = { ...binding, verifier: state.verifier, context: state.context,
    project: state.project, connectionRequest:state.connectionRequest, connectionRef:state.connectionRef, rejected: state.rejected, origin: state.origin };
  let delay = claimIntervalMs;
  let completed = false;
  while (Date.now() < state.until && mine()) {
    try {
      const outcome = await checkPairing(cfg, row, process.env, mine, AbortSignal.timeout(15000));
      if (outcome.backoff) delay = Math.min(delay * 2, 30000);
      if (outcome.failure) await withJoinLock(cfg.globalFile ?? cfg.clientConfig, undefined, () => {
        if (mine()) save(file, outcome.failure === "confirmation_expired"
          ? closedClaim(state, outcome.failure)
          : { baseline: state.baseline, until: Date.now() + 600000, failure: outcome.failure });
      });
      if (outcome.done) { completed = true; break; }
    } catch { delay = Math.min(delay * 2, 30000); }
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  await withJoinLock(cfg.globalFile ?? cfg.clientConfig, undefined, () => {
    const saved = readPairing(file);
    if (saved.pid !== process.pid || saved.verifier !== state.verifier) return;
    if (!completed && state.connectionRequest && mine() && Date.now() >= state.until) {
      save(file, closedClaim(state, "confirmation_timeout"));
    } else removePairing(file);
  });
}

export function runPairingWorker(entry) {
  if (process.argv[1] !== fileURLToPath(entry) || process.argv[2] !== "--resume") return;
  // The parent closes stdin only after publishing this child's pid.
  process.stdin.resume();
  process.stdin.once("end", () => watch().catch(() => { process.exitCode = 1; }));
}

runPairingWorker(import.meta.url);
