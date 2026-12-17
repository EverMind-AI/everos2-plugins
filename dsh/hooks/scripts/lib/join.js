import { createClient } from "./everos.js";
import { afterJoin, useChinese } from "./connection-summary.js";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import { createInterface } from "node:readline/promises";
import { onboarding } from "./connection.js";
import { cloudSettings, usesBrowserIdentity, resolveAccess, credentialStatus, ownerHint, envHint, keyLimit } from "./service.js";
import { startPairing } from "./pairing.js";
import { includesCredential } from "./credentials.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import store from "./profile-store.cjs";
import { loadConfig, normalizeUrl } from "./config.js";

const INVITE_PREFIX = "evr-inv-";
const CODE_LOWER_RE = /evr-inv-[a-z2-7]+/g;
const CODE_ANY_RE = /evr-inv-[a-z2-7]+/gi;
const BARE_SECRET_RE = /^[0-9a-f]{16,128}$/i;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const JOIN_TIMEOUT_MS = 15_000;

/** Decode the `{u, s}` JSON payload inside an `evr-inv-...` code, or null. */
function decodeInvitePayload(code) {
  const c = String(code ?? "").trim();
  if (!c.toLowerCase().startsWith(INVITE_PREFIX)) return null;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of c.slice(INVITE_PREFIX.length).toUpperCase()) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract an `evr-inv-...` invite code from a bare code or pasted invitation text.
 * Checks lowercase matches first so flattened single-line pastes like
 * `evr-inv-<base32>Or open...` stop before the uppercase word.
 */
export function extractInviteCode(text) {
  const raw = String(text ?? "").trim();
  for (const re of [CODE_LOWER_RE, CODE_ANY_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const candidate = m[0].toLowerCase();
      if (decodeInvitePayload(candidate)?.s) return candidate;
    }
  }
  const fallback = /evr-inv-[a-z2-7]+/i.exec(raw);
  if (fallback) return fallback[0].toLowerCase();
  if (BARE_SECRET_RE.test(raw)) return raw;
  return null;
}

/** Decode the engine URL carried inside an `evr-inv-...` code; null for bare secrets or invalid codes. */
export function decodeInviteEngine(code) {
  const payload = decodeInvitePayload(code);
  return typeof payload?.u === "string" ? normalizeUrl(payload.u) : null;
}

export function deviceName() {
  return os.hostname().split(".")[0] || "this-machine";
}

export function existingAbsDir(candidate) {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;
  try {
    return fs.statSync(trimmed).isDirectory() ? trimmed : null;
  } catch {
    return null;
  }
}

export function isInsideDir(parentDir, childDir) {
  const parent = existingAbsDir(parentDir);
  const child = existingAbsDir(childDir);
  if (!parent || !child) return false;
  let realParent = parent;
  let realChild = child;
  try {
    realParent = fs.realpathSync(parent);
    realChild = fs.realpathSync(child);
  } catch {
    // Fall back to lexical comparison if realpath fails.
  }
  const rel = path.relative(realParent, realChild);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * For an allowed `everos_join` PreToolUse call, return a shallow copy of the
 * tool arguments with `cwd` populated from the session's workspace directory
 * when `cwd` is absent and at least one of `name` / `email` still needs git
 * lookup. Returns null when no rewrite is needed or `rawCwd` is unusable.
 */
export function joinUpdatedInput(toolName, rawArgs, rawCwd, pluginRoot = null) {
  if (toolName !== "everos_join") return null;
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  // These codes never require a Git identity. Avoid copying them into hook output.
  if (usesBrowserIdentity(args.code)) return null;
  const kind = decodeInvitePayload(extractInviteCode(args.code))?.k;
  if (kind === "device" || kind === "project") return null;
  if (typeof args.cwd === "string" && args.cwd.trim()) return null;
  const hasName = typeof args.name === "string" && args.name.trim() !== "";
  const hasEmail = typeof args.email === "string" && args.email.trim() !== "";
  if (hasName && hasEmail) return null;
  const validCwd = existingAbsDir(rawCwd);
  if (!validCwd) return null;
  if (pluginRoot && isInsideDir(pluginRoot, validCwd)) return null;
  return { ...args, cwd: validCwd };
}

function readGitConfig(key, cwd, env = process.env) {
  const validCwd = existingAbsDir(cwd);
  if (validCwd) {
    try {
      const out = execFileSync("git", ["config", key], {
        cwd: validCwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      }).trim();
      if (out) return out;
    } catch {
      // Fall through to global git config.
    }
  }
  try {
    const out = execFileSync("git", ["config", "--global", key], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function gitUserName(cwd, env = process.env) {
  return readGitConfig("user.name", cwd, env);
}

export function gitUserEmail(cwd, env = process.env) {
  const out = readGitConfig("user.email", cwd, env);
  return out && out.includes("@") && !/\s/.test(out) ? out : null;
}

export function readProfiles(file) {
  const data = store.load(file);
  return { current: data.default, profiles: data.profiles };
}

export const writeClientConfig = store.write;

// A local receipt can identify the same one-time code, never authorize a key.
function deviceReceipt(key, code) {
  return createHmac("sha256", key).update(code).digest("hex");
}

const bootstrapChoice = "EverOS: this invitation may change your current identity. Nothing was redeemed. Keep this connection or type everos profile add here followed by the invitation to make an independent connection for this assistant.";
const rejectedKey = "EverOS: your saved key was rejected. Nothing was redeemed. Reconnect with a fresh personal connection code for the original identity, then retry the invitation. To switch, type everos profile list.";
const pendingApproval = "EverOS: waiting for admin approval. Your existing request is still pending. This code was not redeemed.";

async function checkSavedIdentity(config, target, fetchImpl, signal) {
  let subject = config.subject;
  // Flat client.json files and environment keys may not carry a subject.
  if (!subject) {
    try {
      const response = await fetchImpl(target + "/api/v3/me", {
        headers: { authorization: "Bearer " + config.key }, redirect: "error", signal,
      });
      const body = await response.json().catch(() => null);
      if (response.status === 401) return rejectedKey;
      if (response.status === 403 && body?.error?.code === "pending_approval") return pendingApproval;
      if (response.ok && body?.data?.management) return ownerHint;
      if (response.ok) subject = body?.data?.subject?.id;
    } catch {
      // An unavailable identity check cannot authorize a switch.
    }
  }
  if (!subject) return "EverOS: unable to verify your current identity. Nothing was redeemed. Check the connection and retry.";
  if (subject === "default") return bootstrapChoice;
  return null;
}

/**
 * Redeem an invite code directly against the engine and save the returned key to client.json.
 * Refuses to overwrite a profile pointing at a different engine unless `force` is true.
 * When this machine is already connected to the same engine with a subject key, sends that
 * key in Authorization so the engine adds the project to the existing person without splitting.
 * Never includes the secret key in the returned user/model-facing message.
 */
export async function redeemInvite({
  rawCode,
  url = null,
  name = null,
  email = null,
  force = false,
  review = false,
  switchPrompt,
  decision,
  config,
  cwd = process.cwd(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  signal = AbortSignal.timeout(JOIN_TIMEOUT_MS),
  activation,
}) {
  if (config.profileError || (config.needsApproval && !switchPrompt)) return { ok: false, message: onboarding(config, env) };
  const access = resolveAccess(rawCode, config, url, env, { decodeInvitePayload, decodeInviteEngine, extractInviteCode });
  if (access.ok === false) return access;
  if (config.envKey) return { ok: false, message: envHint };
  if (String(rawCode).trim() === "connect" && config.key && config.url) {
    let me;
    const auth = await credentialStatus(config, normalizeUrl(config.url), fetchImpl, signal, value => { me = value; });
    if (auth === "verified") {
      const { message } = await afterJoin({ ...config, fetchImpl }, signal, me, { reused: true, zh: useChinese(config, env) });
      return { ok: true, message };
    }
    if (auth !== "rejected") return { ok: false, message: auth === "management" ? ownerHint :
      auth === "pending_approval" ? "Waiting for administrator approval." : "Check your service address and VPN. The saved connection was kept." };
  }
  // An explicit host interaction is required before using an invitation for
  // a different service. Never carry the old credentials to the new one.
  const interactive = review && switchPrompt && !config.independent && !force &&
    !["EVEROS_URL", "EVEROS_PROFILE", "EVEROS_AUTH__CLIENT_CONFIG"].some(k => env[k]?.trim());
  const next = access.targetUrl ?? cloudSettings(config, env).gateway;
  const choose = async () => {
    const { chooseConnection } = await import("./join-switch.js");
    return chooseConnection({ config, target: next, rawCode, env, switchPrompt });
  };
  if (interactive && next && config.url && next !== config.url && access.pair !== "cloud") return choose();
  if (config.needsApproval) return { ok: false, message: onboarding(config, env) };
  if (access.pair) return startPairing(access.pair, config, env, fetchImpl, signal);
  const { service, targetUrl, device, source, code, route, invitation } = access;
  // The user-facing tools require a browser review for first-time applicants.
  // Personal codes and authenticated additions keep their existing protocol.
  if (review && service.acceptsForm && !device && !config.key && !force) {
    const { requestReview } = await import("./join-review.js");
    return requestReview(config, targetUrl, code, source?.s ?? code, env);
  }
  const redeem = () => redeemCode({ targetUrl, activation, decision, service, device, code, route, invitation, config, env, force, name, email, cwd, fetchImpl, signal });

  // Serialize before sending an anonymous request, not just when saving its
  // response. Another assistant may now need consent to reuse the new key.
  try {
    const result = await store.withJoinLock(config.globalFile ?? config.clientConfig, signal, () => {
      const now = loadConfig(env, { assistant: config.assistant, independent: config.independent });
      if (now.needsApproval || now.profileError) return { ok: false, message: onboarding(now, env) };
      if (now.clientConfig !== config.clientConfig || now.profileSnapshot !== config.profileSnapshot ||
          now.key !== config.key || now.url !== config.url || now.profile !== config.profile) {
        return { ok: false, message: "EverOS: your connection changed. Nothing was redeemed. Check everos status and retry." };
      }
      return redeem();
    });
    // Never hold the write lock while waiting for the person.
    if (interactive && result.switchRequired) return choose();
    return result;
  } catch {
    return { ok: false, message: "EverOS: could not finish connecting. Check everos status before retrying." };
  }
}

async function redeemCode({ recovering = false, targetUrl, activation, decision, service, device, code, route, invitation, config, env, force, name, email, cwd, fetchImpl, signal }) {
  const { profiles } = readProfiles(config.clientConfig);
  const savedProfile = profiles[config.profile];
  const savedUrl = savedProfile?.url ? normalizeUrl(savedProfile.url) : null;
  if (savedUrl && savedProfile?.key && savedUrl !== targetUrl && !force) {
    return {
      ok: false,
      message: `EverOS: already connected to ${savedUrl}. This invitation is for ${targetUrl}. Refusing to overwrite silently. Type everos profile list to choose an existing connection or everos profile add here followed by the invitation. You can make it the default after verification.`,
    };
  }
  if (service.acceptsForm && !device && config.key && normalizeUrl(config.url) === targetUrl) {
    const problem = await checkSavedIdentity(config, targetUrl, fetchImpl, signal);
    if (problem) return { ok: false, message: problem, switchRequired: problem === bootstrapChoice };
  }
  const savedDevice = device && config.key && config.key === savedProfile?.key && savedUrl === targetUrl;
  let verified;
  const onVerified = value => { verified = value; };
  if (savedDevice && savedProfile.device_receipt === deviceReceipt(config.key, code)) {
    const data = { subject_id: config.subject, space_id: config.spaceId, kind: "device", status: "joined", key_reused: true };
    const valid = await service.verify(data, device, config.key, fetchImpl, signal, onVerified);
    if (!valid) return { ok: false, message: "EverOS: could not verify the saved connection. No credentials were changed." };
    const { message } = await afterJoin({ ...config, fetchImpl }, signal, verified, { reused: true, zh: useChinese(config, env) });
    return { ok: true, data, message };
  }
  const body = { code };
  if (service.acceptsForm || device) body.device_name = deviceName();
  if (decision) {
    // Never infer name, email or personal memory from Git or model arguments
    // when the person already reviewed a form.
    if (decision.display_name) body.display_name = decision.display_name;
    if (decision.outside_projects === true) body.outside_projects = true;
  } else if (service.acceptsForm && !device) {
    const displayName = (name && String(name).trim()) || gitUserName(cwd, env);
    const resolvedEmail = (email && String(email).trim()) || gitUserEmail(cwd, env);
    if (displayName) body.display_name = displayName;
    if (resolvedEmail) body.email = resolvedEmail;
  }
  const headers = { "content-type": "application/json" };
  let sentAuth = false;
  let recover = recovering;
  if (
    config.url &&
    config.key &&
    // A device code reconnects even the OSS "default" subject. Its bootstrap
    // key must still be omitted for invitations that create a different person.
    (device || config.subject !== "default") &&
    normalizeUrl(config.url) === targetUrl
  ) {
    headers.authorization = `Bearer ${config.key}`;
    sentAuth = true;
  }
  if (service.requiresPairing(device) && !sentAuth) {
    if (invitation) return startPairing(invitation, config, env, fetchImpl, signal);
    return { ok: false, message: "EverOS: connect to the intended identity first, or open the project invitation in your browser." };
  }
  const endpoint = `${targetUrl}/api/v3/${route}`;
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
      signal,
    });
    if (res.status === 401 && sentAuth) {
      if (invitation && service.requiresPairing(device)) return startPairing(invitation, config, env, fetchImpl, signal);
      recover = device;
      // Only a personal code identifies its owner. Anonymous retry of a
      // multi-use invitation would create a second person.
      if (!device && !force) return { ok: false, message: rejectedKey };
      sentAuth = false;
      // Saved key on the same engine was rejected/revoked; retry the explicit
      // invite/connect code anonymously once to recover automatically.
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "manual",
        signal,
      });
    }
  } catch (error) {
    const reason = error?.cause?.code ?? error?.name ?? "network error";
    return { ok: false, message: `EverOS: cannot reach ${targetUrl} (${reason}). Check the network or VPN. A loopback address must be reachable on this computer.` };
  }
  if (res.status >= 300 && res.status < 400) {
    return { ok: false, message: `EverOS: refused redirect (HTTP ${res.status}) from ${targetUrl}; use the engine's direct URL.` };
  }
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const reasonCode = payload?.error?.code ?? payload?.code;
    if (reasonCode === "key_limit") return { ok: false, message: keyLimit };
    if (device && sentAuth && res.status === 403 && payload?.error?.message === "this connect code belongs to another person") {
      return { ok: false, switchRequired: true, message: "This connection code belongs to another person on " + targetUrl +
        ". The current identity is unchanged. Type everos profile list to review saved connections. Only if this is your other identity, type everos profile add here followed by its code." };
    }
    if (sentAuth && service.browserLogin && device && reasonCode === "target_mismatch" &&
        await credentialStatus(config, targetUrl, fetchImpl, signal) === "rejected") {
      return redeemCode({ targetUrl, activation, decision, service, device, code, route, invitation,
        config: { ...config, key: null }, env, force, name, email, cwd, fetchImpl, signal, recovering: true });
    }
    if (sentAuth && service.browserLogin && device && payload?.error?.code === "target_mismatch") {
      return { ok: false, switchRequired: true, message: "EverOS: the saved connection is unavailable or belongs to another identity or service. Check the target. To reconnect only this assistant, type everos profile add here followed by the code. Your original connection was kept." };
    }
    if (sentAuth && service.browserLogin && device && payload?.error?.code === "code_invalid") {
      return { ok: false, message: "EverOS: this code is no longer valid. Your saved connection was not changed." };
    }
    if (res.status === 403 && sentAuth && payload?.error?.code === "pending_approval") {
      return { ok: false, message: pendingApproval };
    }
    if (invitation && sentAuth && payload?.error?.code === "target_mismatch") {
      return startPairing(invitation, config, env, fetchImpl, signal);
    }
    if (service.acceptsForm && sentAuth && res.status === 403 && /^invalid, used, revoked or expired/.test(payload?.error?.message ?? "")) {
      // A flat profile may lack subject metadata. This read can explain a
      // refused code, but it must never authorize or persist a connection.
      const identity = await createClient({ url: targetUrl, key: config.key, fetchImpl }).identity(signal).catch(() => null);
      const who = identity?.subject?.id;
      if (who && (!config.subject || who === config.subject) && (!config.spaceId || config.spaceId === identity.space_id)) {
        return { ok: false, message: "EverOS: your existing identity is still connected, but the code was not accepted. Check project access or request a fresh code." };
      }
    }
    if (!sentAuth && res.status === 403 && /^invalid, used, revoked or expired/.test(payload?.error?.message ?? "")) {
      return { ok: false, message: "EverOS: invitation unavailable. Already joined in a browser? Open Agent tools there and request a personal connection code. Otherwise request a new invitation." };
    }
    const reason = payload?.error?.message;
    const msg = typeof reason === "string" && !includesCredential(reason) && !reason.includes(code) &&
      !(config.key && reason.includes(config.key)) ? reason : `HTTP ${res.status}`;
    return { ok: false, message: `EverOS: invite refused by ${targetUrl}: ${msg}.` };
  }
  const data = payload?.data && typeof payload.data === "object" ? payload.data : null;
  if (!data || (data.key_reused ? !sentAuth : !data.key) || !service.validateReply(data, sentAuth)) {
    return { ok: false, message: `EverOS: unexpected redeem response from ${targetUrl}; credentials were not saved. Generate a fresh code and retry.` };
  }
  if (data.status === "denied" || data.status === "rejected") {
    return { ok: false, message: "EverOS: the project request was denied. Your existing connection is unchanged." };
  }
  if (data.status === "confirming" && service.requiresPairing(device)) {
    return { ok: true, pending: true, data: { project_id: data.project_id, status: data.status },
      message: "EverOS: the project is still confirming membership. Access is not ready. Check the invitation again shortly." };
  }
  if (data.status !== "joined" && data.status !== "pending_approval" && (service.browserLogin || device || data.status != null)) {
    return { ok: false, message: "EverOS: unrecognized invitation status. Check access before retrying." };
  }
  // Validate personal connections before touching the existing profile.
  // Legacy OSS invitations (including pending_approval) keep their original flow.
  if (service.requiresProof(device, data)) {
    const key = data.key_reused ? config.key : data.key;
    const valid = await service.verify(data, device, key, fetchImpl, signal, onVerified);
    if (!valid) {
      return { ok: false, message: "EverOS: could not verify your identity on this service. Credentials were not saved." };
    }
  }
  // A new code may authorize a key we already hold. Refresh only the exact
  // saved profile, never migrate a legacy file or persist an environment key.
  const refresh = data.key_reused && savedDevice && config.clientConfig === config.globalFile &&
    !env.EVEROS_KEY?.trim() && savedProfile.url === targetUrl &&
    (!savedProfile.subject || savedProfile.subject === data.subject_id) &&
    (!savedProfile.space_id || savedProfile.space_id === data.space_id);
  let savedName;
  if ((!data.key_reused && data.key) || refresh) {
    const key = refresh ? config.key : data.key;
    try {
      savedName = writeClientConfig(config.clientConfig, {
        url: targetUrl,
        key,
        subject: data.subject_id ?? null,
        profile: config.profile, spaceId: data.space_id,
        deviceReceipt: device ? deviceReceipt(key, code) : undefined,
        assistant: config.assistant, independent: config.independent, recover,
        expected: config.profileSnapshot, authorized: true, globalFile: config.globalFile,
        env,
      });
    } catch (error) {
      return {
        ok: false,
        message: `EverOS: code redeemed, but could not write ${config.globalFile ?? config.clientConfig}: ${error.message}. Credentials were not saved — fix directory permissions, generate a fresh code, and retry.`,
      };
    }
  }
  if (recover && savedName && savedName !== config.profile) {
    return { ok: false, message: "EverOS: verified a different identity. Your old default was kept. Type everos profile list to review the new connection and choose where to use it." };
  }
  const envOverrideNote = (env.EVEROS_URL || env.EVEROS_KEY)
    ? " Note: EVEROS_URL/EVEROS_KEY in your environment overrides client.json until unset."
    : "";
  const zh = useChinese(config, env);
  const isDevice = data.kind === "device";
  const hasProject = Boolean(data.project_id);
  if (data.status === "pending_approval") {
    const note = data.key_reused
      ? (zh ? "原有连接和记忆范围保持不变。" : "Your existing access is unchanged.")
      : (zh ? "批准前不会自动记录。" : "Automatic memory stays off until approval.");
    return {
      ok: true,
      data: { subject_id: data.subject_id, project_id: data.project_id, status: data.status, key_reused: Boolean(data.key_reused), kind: data.kind ?? "team_link" },
      message: (zh ? `已提交${hasProject ? "项目" : ""}申请，正在等待管理员审批，无需重复提交。` :
        `EverOS: request sent${hasProject ? " for the project" : ""}. Waiting for admin approval. No need to resubmit. `) + note + envOverrideNote,
    };
  }
  const { scope, message } = await afterJoin({
    url: targetUrl, key: data.key_reused ? config.key : data.key, fetchImpl,
    subject: data.subject_id, spaceId: data.space_id,
  }, signal, verified, { zh, reused: data.key_reused, joinedProject: data.project_id });
  const recovery = savedName && (config.independent || (savedName !== config.profile && savedProfile))
    ? (zh ? " 仅此助手使用。若要设为默认连接，请输入 everos profile default " + savedName
      : " Only this assistant changed. To share this connection, type everos profile default " + savedName + ".") : "";
  const hint = zh ? "要批量筛选当前工作区最近 5 天的会话吗？本助手的模型可能在云端运行，将看到项目简介、标题、预览和每条会话最多 4 段过滤后的提问。导入前会另行确认。"
    : "Review the last 5 days of workspace history in one batch? This agent’s model may run in the cloud and see project context, titles, previews and up to four filtered questions per session. Import requires separate confirmation.";
  return {
    ok: true,
    data: { subject_id: data.subject_id, project_id: data.project_id, status: data.status, access: data.access, automatic_memory: scope, key_reused: Boolean(data.key_reused), kind: data.kind ?? (isDevice ? "device" : "named") },
    message: [message + recovery + envOverrideNote, activation, scope && !data.key_reused && hint].filter(Boolean).join("\n"),
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

async function runCli(argv) {
  let stdin = false;
  let independent = false;
  let rawCode = null;
  let name = null;
  let email = null;
  let url = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--code" || arg === "--join") && i + 1 < argv.length) rawCode = argv[++i];
    else if (arg === "--stdin") stdin = true;
    else if (arg === "--independent") independent = true;
    else if (arg === "--name" && i + 1 < argv.length) name = argv[++i];
    else if (arg === "--email" && i + 1 < argv.length) email = argv[++i];
    else if (arg === "--url" && i + 1 < argv.length) url = argv[++i];
    else if (!arg.startsWith("-") && rawCode === null) rawCode = arg;
  }
  const config = loadConfig(process.env, { independent });
  if (stdin) {
    if (rawCode) throw new Error("Supply one connection code only.");
    if (process.stdin.isTTY) {
      process.stderr.write("Paste a single code (hidden), then press Enter: ");
      const input = createInterface({ input: process.stdin, terminal: true });
      try {
        rawCode = await input.question("");
      } finally {
        input.close();
        process.stderr.write("\n");
      }
    } else {
      rawCode = fs.readFileSync(0, "utf8").trim();
    }
  }
  if (!rawCode || argv.includes("--help")) {
    process.stderr.write("Usage: node join.js <invite-code> | --stdin [--independent] [--name <name>] [--email <email>] [--url <service>]\n");
    process.stderr.write(`${onboarding(config)}\n`);
    process.stderr.write("Use --independent only to start a separate connection for this assistant while keeping an older shared configuration.\n");
    process.exitCode = argv.includes("--help") ? 0 : 2;
    return;
  }
  const res = await redeemInvite({ rawCode, url, name, email, config, review: true, switchPrompt: () => "browser" });
  (res.ok ? process.stdout : process.stderr).write(`${res.message}\n`);
  process.exitCode = res.ok ? 0 : 1;
}

if (isDirectRun()) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`EverOS: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
