// Browser consent for this installation. Only the public challenge is shared.
// The verifier and the resulting key never enter the tool response or argv.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_NAME } from "./constants.js";
import { loadConfig, normalizeUrl, readJsonObject } from "./config.js";
import { cloudSettings, verifyConnection } from "./connection.js";
import { deviceName, writeClientConfig } from "./join.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const claimPath = "/console/everos2/assistant-claims";
const failure = message => ({ ok: false, message: "EverOS: " + message });
const paused = "Existing credentials were kept. Use a separate profile or reconnect explicitly.";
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
    { stdio: "ignore", detached: true, env, windowsHide: true });
  child.unref();
  state.pid = child.pid;
  save(file, state);
}

// Never expose the verifier, challenge, raw server errors or an invitation.
export function pairingStatus(config) {
  if (!config.clientConfig || !config.profile) return null;
  const state = readJsonObject(fileFor(config));
  if (state.baseline !== baseline(config) || !(state.until > Date.now())) return null;
  if (state.verifier) return { connection: "pending", next: "Finish the existing browser request or wait for approval. Do not start a second request." };
  if (state.failure === "key_limit") return { connection: "key_limit", next: "No credential was issued. Review unused keys and plan limits in this space, then reconnect. Never disconnect another assistant automatically." };
  if (state.failure) return { connection: "not_authorized", next: "The request could not be completed. Check the account and space before starting again." };
  return null;
}

export function resumePairing(env = process.env) {
  const cfg = loadConfig(env);
  const file = fileFor(cfg);
  const state = readJsonObject(file);
  if (state.verifier && state.until > Date.now() && baseline(cfg) === state.baseline && !running(state.pid)) launch(file, state, env);
}

// Only locally configured Cloud origins can start browser pairing. Old code-only
// and self-hosted invitations continue down the original redemption path.
export function cloudInvite(raw, config, env) {
  const { web, gateway } = cloudSettings(config, env);
  const text = String(raw ?? "").trim();
  if (text === "cloud") return "cloud";
  if (/^[a-z2-7]{26}$/i.test(text)) {
    // Preserve a legacy hexadecimal secret on a configured OSS connection.
    if (/^[a-f2-7]+$/i.test(text) && config.url && normalizeUrl(config.url) !== gateway) return null;
    return gateway && web ? text.toUpperCase() : false;
  }
  const urls = text.match(/https?:\/\/[^\s<>"']+\/join\/[^\s<>"']+/gi) ?? [];
  if (!urls.length) return null;
  if (urls.length !== 1 || !web) return false;
  const link = new URL(urls[0].replace(/[),。，。]+$/, ""));
  if (link.origin !== new URL(web).origin || link.username || link.password || link.hash || link.search) return false;
  const code = /^\/join\/([a-z2-7]{26}|evr-inv-[a-z2-7]+)$/i.exec(link.pathname)?.[1];
  return !code ? false : code.length === 26 ? code.toUpperCase() : code.toLowerCase();
}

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
    return failure("Check the configured Cloud service. " + paused);
  }
  if (config.key && code.length === 26) {
    try {
      const { data, error } = await post(gateway, { team_code: code }, config.key, signal, fetchImpl);
      if (data?.key_reused && await verifyConnection({ target: gateway, data, cloud: true, device: true, key: config.key, fetchImpl, signal })) {
        return { ok: true, message: "EverOS: already a member of this team. Verified and reused the existing connection." };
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
  const suffix = config.key && !fixed(env) ? ".connected" : "";
  const url = new URL("/join/" + target, web).href + "#pair=" + AGENT_NAME + "." + challenge + suffix;
  return { ok: true, pending: true, message: "EverOS: open this private link to review and authorize your assistant:\n" + url +
    "\nCheck that your browser shows " + match.slice(0,4) + " " + match.slice(4) +
    ". Never forward this link. No key or connection code is needed. If approval is required, connection finishes automatically after approval before the invitation expires." };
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
  const body = { verifier: state.verifier, assistant: AGENT_NAME, device_name: deviceName(), context_hash: state.context };
  let delay = 1300;
  while (Date.now() < state.until && mine()) {
    try {
      const { status, data, error } = await post(gateway, body, cfg.key, AbortSignal.timeout(15000));
      if (status >= 400 && status < 500 && status !== 429) {
        if (mine()) save(file, { baseline: state.baseline, until: Date.now() + 600000,
          failure: error === "key_limit" ? error : "not_authorized" });
        return;
      }
      if (data?.status === "joined") {
        const switched = data.switched === true && cfg.key && !fixed(process.env);
        const key = data.key_reused ? cfg.key : data.key;
        if ((cfg.key && !data.key_reused && !switched) || (data.key_reused && data.key) || !key || !mine()) break;
        const valid = await verifyConnection({ target: gateway, data, device: true, cloud: true, key,
          fetchImpl: fetch, signal: AbortSignal.timeout(15000) });
        if (!valid || !mine()) break;
        if (!data.key_reused) {
          writeClientConfig(cfg.clientConfig, { url: gateway, key, subject: data.subject_id,
            profile: cfg.profile, spaceId: data.space_id, assistant: AGENT_NAME,
            independent: Boolean(switched || cfg.independent), expected: cfg.profileSnapshot, authorized: true, globalFile: cfg.globalFile });
        }
        break;
      }
      if (["pending_approval", "confirming"].includes(data?.status)) {
        const expiry = Date.parse(data.expires_at);
        if (!Number.isFinite(expiry) || !mine()) break;
        if (state.until !== expiry) { state.until = expiry; save(file, state); }
        delay = Math.min(delay * 1.5, 60000);
      } else if (data?.status !== "awaiting_confirmation") {
        delay = Math.min(delay * 2, 30000);
      }
    } catch { delay = Math.min(delay * 2, 30000); }
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  if (readJsonObject(file).pid === process.pid) fs.rmSync(file, { force: true });
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--resume") {
  watch().catch(() => { process.exitCode = 1; });
}
