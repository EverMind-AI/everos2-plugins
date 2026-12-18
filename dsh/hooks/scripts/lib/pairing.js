// Browser consent for this installation. Only the public challenge is shared.
// The verifier and the resulting key never enter the tool response or argv.
import store from "./profile-store.cjs";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_NAME } from "./constants.js";
import { loadConfig, normalizeUrl, readJsonObject } from "./config.js";
import { cloudSettings, keyLimit, credentialStatus, verifyConnection } from "./service.js";
import { deviceName, writeClientConfig } from "./join.js";
import { afterJoin, useChinese } from "./connection-summary.js";
import { markOlderImports } from "./history-owner.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const claimPath = "/console/everos2/assistant-claims";
const failure = message => ({ ok: false, message: "EverOS: " + message });
const paused = "Existing credentials were kept. Ask your assistant to open saved connections or connect separately.";
const fileFor = cfg => cfg.clientConfig + "." + AGENT_NAME + "." + hash(cfg.profile).slice(0, 12) + ".pair";
const baseline = cfg => hash(JSON.stringify([cfg.clientConfig, cfg.profile, cfg.url, cfg.key, cfg.profileSnapshot]));
const fixed = env => ["EVEROS_AUTH__CLIENT_CONFIG", "EVEROS_PROFILE", "EVEROS_KEY", "EVEROS_URL"].some(k => env[k]?.trim());

function save(file, state) {
  fs.mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
  const tmp = file + "." + randomBytes(8).toString("hex");
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}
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
    const state = readJsonObject(file);
    return state.baseline === id && state.review === review && state.pid === process.pid && (!checkTime || state.until > Date.now());
  };
  return {
    baseline: id,
    start: (review, until, reply) => save(file, { review, until, reply, baseline: id, pid: process.pid }),
    active: review => mine(review) && cfg.isCurrent(),
    clear: review => { if (mine(review, false)) fs.rmSync(file, { force: true }); },
  };
}

// Host input only. The marker identifies one waiting worker, not an
// invitation. Never interpret text inside a quote, tool call or paste.
export async function projectReply(config, session, text, allowed) {
  if (!config.key || !config.clientConfig || !config.profile || !session) return null;
  const state = readJsonObject(fileFor(config));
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
    const res = await fetch("http://127.0.0.1:" + reply.port + "/agent/confirm", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(accepted ? 13000 : 1000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: state.review, accept: accepted }),
    });
    if (res.ok && accepted) {
      const result = (await res.json())?.data;
      if (typeof result?.message === "string" && result.message) return result.message;
    }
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
    const extra = loadConfig(env, { independent: true });
    if (extra.globalFile === config.globalFile && fileFor(extra) !== fileFor(config)) choices.push(extra);
  } catch { /* An explicit local override cannot be paired independently. */ }
  return choices;
}

export function pairingStatus(config, env = process.env) {
  if (!config.clientConfig || !config.profile) return null;
  return selections(config, env).map(statusFor).find(Boolean) ?? null;
}
function statusFor(config) {
  const state = readJsonObject(fileFor(config));
  if (state.baseline !== baseline(config) || !(state.until > Date.now())) return null;
  if (state.reply && state.review && running(state.pid)) return { connection: "pending", next: "Confirm or cancel the project invitation in the original conversation." };
  if (state.review && running(state.pid)) return { connection: "pending", next: "Finish the pending request in your browser. Only you can confirm it." };
  if (state.verifier) return { connection: "pending", next: "Finish the existing browser request or wait for approval. Do not start a second request." };
  if (state.failure === "select") return { connection: "needs_confirmation", next: "Verified a different identity. Open saved connections to choose it or keep the current target." };
  if (state.failure === "key_limit") return { connection: "key_limit", next: keyLimit };
  if (state.failure) return { connection: "not_authorized", next: "The request could not be completed. Check the identity and service before starting again." };
  return null;
}

export function cancelPairing(config, env) {
  for (const cfg of selections(config, env)) {
    const file = fileFor(cfg);
    if (readJsonObject(file).baseline === baseline(cfg)) fs.rmSync(file, { force: true });
  }
}

export function resumePairing(env = process.env) {
  for (const cfg of selections(loadConfig(env), env)) {
    const file = fileFor(cfg);
    const state = readJsonObject(file);
    if (state.verifier && state.until > Date.now() && baseline(cfg) === state.baseline && !running(state.pid)) launch(file, state, env);
  }
}

export { cloudInvite } from "./service.js";

async function post(gateway, body, key, signal, fetchImpl = fetch) {
  const headers = { "content-type": "application/json" };
  if (key) headers.authorization = "Bearer " + key;
  const res = await fetchImpl(gateway + claimPath, {
    method: "POST", headers, redirect: "error", signal, body: JSON.stringify(body),
  });
  const payload = await res.json();
  return { status: res.status, error: payload?.error?.code ?? payload?.code, data: res.ok ? payload?.data : null };
}

export async function startPairing(code, config, env, fetchImpl, signal) {
  const { gateway, web } = cloudSettings(config, env);
  if (!web || !gateway || (config.url && normalizeUrl(config.url) !== gateway && (config.key || env.EVEROS_URL?.trim()))) {
    return failure("Check the configured EverOS address" + (gateway ? " (" + gateway + ")" : "") + ". " + paused);
  }
  const auth = await credentialStatus(config, gateway, fetchImpl, signal);
  if (auth === "unverified") return failure("Cannot verify this service. Check your network or VPN and try again.");
  if (auth === "pending_approval") return failure("Your request is still waiting for approval.");
  if (auth === "management") return failure("Use a personal connection from Agent tools.");
  // A team lookup can only confirm an existing membership. It cannot join or issue a key.
  if (auth === "verified" && code.length === 26) {
    try {
      const { data, error } = await post(gateway, { team_code: code }, config.key, signal, fetchImpl);
      let me;
      if (data?.key_reused && await verifyConnection({ target: gateway, data, cloud: true, device: true,
        key: config.key, fetchImpl, signal, onVerified: value => { me = value; } })) {
        const { message } = await afterJoin({ ...config, fetchImpl }, signal, me, { reused: true, zh: useChinese(config, env) });
        return { ok: true, message };
      }
      if (error !== "target_mismatch") return failure(paused);
    } catch { return failure("Cannot verify this invitation. " + paused); }
  }
  const file = fileFor(config);
  const context = hash(code);
  let state = readJsonObject(file);
  if (!state.verifier || state.until <= Date.now() || state.baseline !== baseline(config) || state.context !== context ||
      state.gateway !== gateway || state.web !== web) {
    state = { verifier: randomBytes(32).toString("hex"), context, gateway, web,
      baseline: baseline(config), until: Date.now() + 600000,
      independent: Boolean(config.independent) };
  }
  if (!running(state.pid)) launch(file, state, env);
  const challenge = hash(state.verifier);
  const match = challenge.slice(0, 8).toUpperCase();
  const target = code === "cloud" ? "assistant" : code;
  const suffix = auth === "verified" && !fixed(env) ? ".connected" : "";
  const url = new URL("/join/" + target, web).href + "#pair=" + AGENT_NAME + "." + challenge + suffix;
  return { ok: true, pending: true, reviewUrl: url, message: "EverOS: review and authorize your assistant in your browser. If the page did not open, use this private link:\n" + url +
    "\nCheck that your browser shows " + match.slice(0,4) + " " + match.slice(4) +
    ". Review the memory options yourself. Never forward this link. Connection finishes after any required approval." };
}

async function watch() {
  const independent = process.argv.includes("--independent");
  const current = () => loadConfig(process.env, { independent });
  const cfg = current();
  const file = fileFor(cfg);
  const state = readJsonObject(file);
  const { gateway, web } = cloudSettings(cfg);
  const mine = () => {
    const saved = readJsonObject(file);
    const now = current();
    const target = cloudSettings(now);
    return saved.pid === process.pid && saved.verifier === state.verifier && state.baseline === baseline(now)
      && target.gateway === gateway && target.web === web && state.gateway === gateway && state.web === web;
  };
  if (!state.verifier || !mine()) return;
  let rejected = false;
  const body = { verifier: state.verifier, assistant: AGENT_NAME, device_name: deviceName(), context_hash: state.context };
  let delay = 1300;
  // Serialize one claim and its verified save with other local writers.
  // Release before sleeping, including while the user or an admin decides.
  async function claim() {
    if (!mine()) return "done";
    const { status, data, error } = await post(gateway, body, rejected ? null : cfg.key, AbortSignal.timeout(15000));
    if (!rejected && cfg.key && (status === 401 || error === "target_mismatch") &&
        await credentialStatus(cfg, gateway, fetch, AbortSignal.timeout(10000)) === "rejected") {
      rejected = true;
      return "retry";
    }
    if (status >= 400 && status < 500 && status !== 429) {
      if (mine()) save(file, { baseline: state.baseline, until: Date.now() + 600000,
        failure: error === "key_limit" ? error : "not_authorized" });
      return "done";
    }
    if (data?.status === "joined") {
      const switched = !rejected && data.switched === true && cfg.key && !fixed(process.env);
      const key = data.key_reused ? (!rejected && cfg.key) : data.key;
      if ((cfg.key && !data.key_reused && !switched && !rejected) || (data.key_reused && data.key) || !key || !mine()) return "done";
      let identity;
      const valid = await verifyConnection({ target: gateway, data, device: true, cloud: true, key,
        fetchImpl: fetch, signal: AbortSignal.timeout(15000), onVerified: value => { identity = value; } });
      if (!valid || !mine()) return "done";
      if (!data.key_reused) {
        const name = writeClientConfig(cfg.clientConfig, { url: gateway, key, subject: data.subject_id,
          profile: cfg.profile, spaceId: data.space_id, assistant: AGENT_NAME,
          recover: rejected, independent: Boolean(switched || cfg.independent), expected: cfg.profileSnapshot, authorized: true, globalFile: cfg.globalFile });
        if (rejected && name !== cfg.profile) {
          save(file, { baseline: baseline(current()), until: Date.now() + 600000, failure: "select" });
          return "done";
        }
        if (rejected) {
          try { markOlderImports(cfg, identity); }
          catch { /* Leave unverifiable history on the old connection. */ }
        }
      }
      return "done";
    }
    if (["pending_approval", "confirming"].includes(data?.status)) {
      const expiry = Date.parse(data.expires_at);
      if (!Number.isFinite(expiry) || !mine()) return "done";
      if (state.until !== expiry) { state.until = expiry; save(file, state); }
      delay = Math.min(delay * 1.5, 60000);
    } else if (data?.status !== "awaiting_confirmation") {
      delay = Math.min(delay * 2, 30000);
    }
    return "wait";
  }
  while (Date.now() < state.until && mine()) {
    try {
      const outcome = await store.withJoinLock(cfg.globalFile ?? cfg.clientConfig, undefined, claim);
      if (outcome === "done") break;
      if (outcome === "retry") continue;
    } catch { delay = Math.min(delay * 2, 30000); }
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  if (readJsonObject(file).pid === process.pid) fs.rmSync(file, { force: true });
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--resume") {
  // The parent closes stdin only after publishing this child's pid.
  process.stdin.resume();
  process.stdin.once("end", () => watch().catch(() => { process.exitCode = 1; }));
}
