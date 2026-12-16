import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createInterface } from "node:readline/promises";
import { cloudSettings, onboarding, redemptionRoute, verifyConnection } from "./connection.js";
import { cloudInvite, startPairing } from "./pairing.js";
import { includesCredential } from "./credentials.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, normalizeUrl, readJsonObject } from "./config.js";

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
  const existing = readJsonObject(file);
  const hasFlat = Boolean(!existing.profiles && existing.url && existing.key);
  const current = typeof existing.current === "string" && existing.current.trim()
    ? existing.current.trim()
    : (hasFlat ? "default" : null);
  const profiles = existing.profiles && typeof existing.profiles === "object" && !Array.isArray(existing.profiles)
    ? { ...existing.profiles }
    : (hasFlat ? { default: { url: existing.url, key: existing.key, subject: existing.subject ?? null } } : {});
  return { current, profiles };
}

/**
 * Persist `{url, key, subject}` into the multi-profile client.json (owner-only 0600),
 * preserving other saved profiles. When `EVEROS_PROFILE` targets a non-current profile
 * and another `current` profile already exists, keeps `current` unchanged for other sessions.
 */
export function writeClientConfig(file, { url, key, subject, profile, env = process.env }) {
  const { current: prevCurrent, profiles } = readProfiles(file);
  const envProfile = typeof env.EVEROS_PROFILE === "string" && env.EVEROS_PROFILE.trim() ? env.EVEROS_PROFILE.trim() : null;
  const name = profile || envProfile || prevCurrent || "default";
  const entry = { url, key, subject: subject ?? null };
  profiles[name] = entry;
  const keepCurrent = Boolean(envProfile && prevCurrent && envProfile !== prevCurrent && profiles[prevCurrent]);
  const activeName = keepCurrent ? prevCurrent : name;
  const activeEntry = profiles[activeName];
  const payload = `${JSON.stringify({ current: activeName, profiles, ...activeEntry }, null, 2)}\n`;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows filesystems or restricted parent dirs do not support POSIX chmod bits.
  }
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Windows filesystems do not support POSIX chmod bits.
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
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
  config,
  cwd = process.cwd(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  signal = AbortSignal.timeout(JOIN_TIMEOUT_MS),
}) {
  let invitation;
  try { invitation = cloudInvite(rawCode, config, env); } catch { invitation = false; }
  if (invitation === false || (invitation && url && normalizeUrl(url) !== cloudSettings(config, env).gateway)) {
    return { ok: false, message: "EverOS: use the original invitation for the configured Cloud site. No credentials were sent." };
  }
  if (invitation === "cloud" || invitation?.length === 26) return startPairing(invitation, config, env, fetchImpl, signal);
  const code = invitation || extractInviteCode(rawCode);
  if (!code) {
    return {
      ok: false,
      message: "EverOS: no invite code (evr-inv-...) found. Paste the invite code or the full invitation message.",
    };
  }
  const source = decodeInvitePayload(code);
  const embedded = decodeInviteEngine(code);
  if (invitation && (source?.k !== "project" || !embedded || embedded !== cloudSettings(config, env).gateway)) {
    return { ok: false, message: "EverOS: the project invitation does not match your Cloud service." };
  }
  const explicit = normalizeUrl(url);
  const targetUrl = explicit ?? embedded ?? normalizeUrl(config.url);
  if ((url && !explicit) || (source?.u && !embedded) || (embedded && explicit && embedded !== explicit) ||
      (env.EVEROS_URL?.trim() && normalizeUrl(env.EVEROS_URL) !== targetUrl) ||
      (env.EVEROS_KEY?.trim() && normalizeUrl(config.url) !== targetUrl)) {
    return { ok: false, message: "EverOS: service addresses do not match. Existing credentials were kept." };
  }
  if (!targetUrl) {
    return {
      ok: false,
      message: "EverOS: this invite code does not carry an engine address; ask your admin for an invite code that includes the engine URL.",
    };
  }
  const { profiles } = readProfiles(config.clientConfig);
  const savedProfile = profiles[config.profile];
  const savedUrl = savedProfile?.url ? normalizeUrl(savedProfile.url) : null;
  if (savedUrl && savedProfile?.key && savedUrl !== targetUrl && !force) {
    return {
      ok: false,
      message: `EverOS: profile "${config.profile}" in ${config.clientConfig} is already connected to ${savedUrl}, while this invite is for ${targetUrl}. Refusing to overwrite silently. Ask the user to confirm switching from ${savedUrl} to ${targetUrl}; once they confirm, back up ${config.clientConfig} (for example: mv "${config.clientConfig}" "${config.clientConfig}.bak") and retry everos_join, or set EVEROS_PROFILE=<name> to keep both engines.`,
    };
  }
  const device = source?.k === "device";
  const { gateway } = cloudSettings(config, env);
  const route = redemptionRoute(targetUrl, gateway, device);
  if (!route) return { ok: false, message: "EverOS: check your local Cloud settings before connecting." };
  const cloud = targetUrl === gateway;
  const body = { code };
  if (!cloud || device) body.device_name = deviceName();
  if (!cloud && !device) {
    const displayName = (name && String(name).trim()) || gitUserName(cwd, env);
    const resolvedEmail = (email && String(email).trim()) || gitUserEmail(cwd, env);
    if (displayName) body.display_name = displayName;
    if (resolvedEmail) body.email = resolvedEmail;
  }
  const headers = { "content-type": "application/json" };
  let sentAuth = false;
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
  if (cloud && !device && !sentAuth) {
    if (invitation) return startPairing(invitation, config, env, fetchImpl, signal);
    return { ok: false, message: "EverOS: connect to the target space first, or open the project invitation in your browser." };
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
    if (!cloud && res.status === 401 && sentAuth) {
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
    return { ok: false, message: `EverOS: cannot reach ${targetUrl} (${reason}).` };
  }
  if (res.status >= 300 && res.status < 400) {
    return { ok: false, message: `EverOS: refused redirect (HTTP ${res.status}) from ${targetUrl}; use the engine's direct URL.` };
  }
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    if (invitation && sentAuth && payload?.error?.code === "target_mismatch") {
      return startPairing(invitation, config, env, fetchImpl, signal);
    }
    const reason = payload?.error?.message;
    const msg = typeof reason === "string" && !includesCredential(reason) && !reason.includes(code) &&
      !(config.key && reason.includes(config.key)) ? reason : `HTTP ${res.status}`;
    return { ok: false, message: `EverOS: invite refused by ${targetUrl}: ${msg}.` };
  }
  const data = payload?.data && typeof payload.data === "object" ? payload.data : null;
  if (!data || (data.key_reused ? !sentAuth : !data.key) || (cloud && sentAuth && !data.key_reused)) {
    return { ok: false, message: `EverOS: unexpected redeem response from ${targetUrl}; credentials were not saved. Generate a fresh code and retry.` };
  }
  // Validate personal connections before touching the existing profile.
  // Legacy OSS invitations (including pending_approval) keep their original flow.
  if (cloud || device || data.kind === "device" || data.space_id) {
    const key = data.key_reused ? config.key : data.key;
    const valid = await verifyConnection({
      target: targetUrl, data, device: device || (!cloud && data.kind === "device"),
      cloud: cloud || Boolean(data.space_id), key, fetchImpl, signal,
    });
    if (!valid) {
      return { ok: false, message: "EverOS: could not verify the subject or space. Credentials were not saved." };
    }
  }
  if (!data.key_reused && data.key) {
    try {
      writeClientConfig(config.clientConfig, {
        url: targetUrl,
        key: data.key,
        subject: data.subject_id ?? null,
        profile: config.profile,
        env,
      });
    } catch (error) {
      return {
        ok: false,
        message: `EverOS: code redeemed, but could not write ${config.clientConfig}: ${error.message}. Credentials were not saved — fix directory permissions, generate a fresh code, and retry.`,
      };
    }
  }
  const envOverrideNote = (env.EVEROS_URL || env.EVEROS_KEY)
    ? " Note: EVEROS_URL/EVEROS_KEY in your environment overrides client.json until unset."
    : "";
  const who = data.subject_id || "member";
  const isDevice = data.kind === "device";
  const hasProject = Boolean(data.project_id);
  const project = data.project_id || "";
  if (data.status === "pending_approval") {
    const pendingDetail = hasProject
      ? (data.key_reused
        ? `Your existing credentials stay active; project ${project} will appear once approved.`
        : `Your credentials were saved locally to ${config.clientConfig}, and memory/workspace access stays inactive until an admin approves your request for project ${project}.`)
      : (data.key_reused
        ? "Your existing credentials stay active; workspace access will update once a team admin approves."
        : `Your credentials were saved locally to ${config.clientConfig}, and memory/workspace access stays inactive until a team admin approves your request.`);
    return {
      ok: true,
      data: { subject_id: data.subject_id, project_id: data.project_id, status: data.status, key_reused: Boolean(data.key_reused), kind: data.kind ?? "team_link" },
      message: `EverOS: invite redeemed for ${targetUrl} as ${who}. Waiting for admin approval. ${pendingDetail}${envOverrideNote}`,
    };
  }
  const savedNote = data.key_reused ? "Your existing credentials were reused" : `Credentials saved to ${config.clientConfig}`;
  const headline = isDevice
    ? (data.key_reused
      ? `EverOS: already connected to ${targetUrl} as ${who}.`
      : `EverOS: connected to ${targetUrl} as ${who}.`)
    : hasProject
      ? `EverOS: joined project ${project} as ${data.access ?? "member"} (${who}) on ${targetUrl}.`
      : `EverOS: joined workspace on ${targetUrl} as ${who}.`;
  return {
    ok: true,
    data: { subject_id: data.subject_id, project_id: data.project_id, status: data.status, access: data.access, key_reused: Boolean(data.key_reused), kind: data.kind ?? (isDevice ? "device" : "named") },
    message: `${headline} ${savedNote}; memory is active from your next message.${envOverrideNote} You can ask later to import this workspace's recent session history (up to 7 days). No reply is required now. Preview each session's actual destination before importing; the invitation project is not the default. Use the import-history skill.`,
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
  const res = await redeemInvite({ rawCode, url, name, email, config });
  (res.ok ? process.stdout : process.stderr).write(`${res.message}\n`);
  process.exitCode = res.ok ? 0 : 1;
}

if (isDirectRun()) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`EverOS: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
