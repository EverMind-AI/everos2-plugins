import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  PROMPT_KEY_MAX_CHARS,
  STATE_LOCK_TIMEOUT_MS,
  STATE_MAX_PROMPTS,
  STATE_TTL_DAYS,
} from "../ports/constants.js";
import { preserveSession, sessionBinding } from "../core/memory/session-policy.js";
import { applyConnectionScope, isValidDiskState, parseState } from "./state-data.js";
export {
  LEDGER_KEYS, applyConnectionScope, emptyLedger, ledgerOf, mergeLedger, replaceEngineIdentity,
} from "./state-data.js";

/**
 * Per host session, under the data directory.
 *
 * Security & durability invariants:
 * - Only a missing file (`ENOENT`) defaults to `upload: true`. Any corrupt or
 *   unreadable state file fails CLOSED (`ok: false`, `upload: false`) so hooks
 *   pause via `upload: false` and MCP tools fail closed via `readStateDetail().ok === false`;
 *   explicit `/everos:off` or `/everos:on` can reset a damaged file.
 * - All mutations run under a per-session `wx` lockfile with live-PID checks,
 *   re-read -> mutate -> same-directory atomic rename. On lock timeout we NEVER
 *   fall back to a lockless overwrite.
 * - Connection-scoped caches (`ledger`, `allowedTurns`, `boundProject`,
 *   `project`, `writeMode`, `engineCompactions`, frontiers, etc.) are isolated
 *   per `(url, profile, subject, keyTag)` via `ensureConnectionScope`, while
 *   global privacy state (`upload`, `privacyGen`, `hadOffGap`) persists across
 *   connection switches.
 */
const EMPTY = () => ({ wrote: false, warned: false, recalls: 0, prompts: {}, upload: true, destination: "auto" });

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const CORRUPT_LOCK_REAP_MS = 60_000;

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

/** Stable connection key for isolating caches per engine/account (never stores raw key). */
export function connectionKey(config, subject = config?.subject ?? null) {
  if (!config || (!config.url && !config.key)) return null;
  const keyTag = config.key ? createHash("sha256").update(config.key).digest("hex").slice(0, 12) : null;
  return JSON.stringify([config.url ?? null, config.profile ?? "default", subject ?? config.subject ?? null, keyTag, ...(config.spaceId ? [config.spaceId] : [])]);
}

/**
 * The engine session id (`^[A-Za-z0-9_-]{1,64}$`) for a host session id. Claude
 * Code and Codex hand out UUIDs, which pass as they are; anything else is
 * replaced by a digest rather than mangled into a neighbour's id.
 */
export function sessionIdFor(hostSessionId) {
  const raw = String(hostSessionId ?? "").trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(raw)
    ? raw
    : `h${createHash("sha256").update(raw).digest("hex").slice(0, 40)}`;
}

/** The persisted engine identity; the host identity still names the state file. */
export function engineSessionIdFor(dataDir, hostSessionId) {
  return readState(dataDir, hostSessionId).engineSessionId || sessionIdFor(hostSessionId);
}

/** Stable retries survive a lost state file and stay inside the API id limit. */
export function nextEngineSessionId(baseId, attempt) {
  if (!Number.isSafeInteger(attempt) || attempt < 2) throw new RangeError("invalid session attempt");
  const suffix = `-r${attempt}`;
  return `${sessionIdFor(baseId).slice(0, 64 - suffix.length)}${suffix}`;
}

function stateDir(dataDir) {
  return path.join(dataDir, "state");
}

export function statePath(dataDir, hostSessionId) {
  return path.join(stateDir(dataDir), `${sessionIdFor(hostSessionId)}.json`);
}

export function lockPathFor(dataDir, hostSessionId) {
  return `${statePath(dataDir, hostSessionId)}.lock`;
}

/**
 * Read state while distinguishing absent files (`ENOENT`, defaults to
 * `upload: true`) from corrupt/unreadable or structurally invalid files
 * (fails CLOSED with `ok: false` and `upload: false` so hooks stop automatic
 * recall/capture and MCP tools fail closed via `ok === false` until recovered).
 */
export function readStateDetail(dataDir, hostSessionId) {
  const file = statePath(dataDir, hostSessionId);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isValidDiskState(raw)) {
      return { ok: false, missing: false, state: { ...EMPTY(), upload: false }, reason: "corrupt" };
    }
    return { ok: true, missing: false, state: parseState(raw) };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { ok: true, missing: true, state: EMPTY() };
    }
    return { ok: false, missing: false, state: { ...EMPTY(), upload: false }, reason: "read_error", error };
  }
}

export function readState(dataDir, hostSessionId) {
  return readStateDetail(dataDir, hostSessionId).state;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function tryReapDeadLock(lockPath) {
  let statBefore;
  let text;
  try {
    statBefore = fs.statSync(lockPath);
    text = fs.readFileSync(lockPath, "utf8");
  } catch {
    return false;
  }
  let dead = false;
  if (text.trim() !== "") {
    try {
      const parsed = JSON.parse(text);
      if (Number.isInteger(parsed?.pid) && parsed.pid > 0) {
        if (isPidAlive(parsed.pid)) return false;
        dead = true;
      }
    } catch {
      // Unparseable lock file: only reap once genuinely old so we never cut off a concurrent writer.
    }
  }
  if (!dead && Date.now() - statBefore.mtimeMs <= CORRUPT_LOCK_REAP_MS) {
    return false;
  }
  try {
    const statAfter = fs.statSync(lockPath);
    if (statAfter.ino !== statBefore.ino || statAfter.mtimeMs !== statBefore.mtimeMs) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(lockPath, timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let delay = 5;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") return false;
      if (tryReapDeadLock(lockPath)) continue;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      sleepSync(Math.min(delay, left));
      delay = Math.min(delay * 2, 25);
    }
  }
}

function releaseLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch { /* already gone */ }
}

function atomicWrite(file, state) {
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
    return true;
  } catch {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
    return false;
  }
}

// A live MCP bridge may have listed only personal tools before approval.
// Signal it to ask the engine again. This file never grants access.
export const toolRefreshFile = (dataDir) => path.join(dataDir, ".tools-changed");
export function requestToolRefresh(dataDir) {
  atomicWrite(toolRefreshFile(dataDir), Date.now());
}

/**
 * Locked read-modify-write for a session state file. Never writes locklessly on
 * timeout, and refuses to clobber an unreadable/corrupt file unless the caller
 * explicitly authorizes recovery (`allowCorruptReset: true`, e.g. `/off`, `/on`).
 */
export function mutateState(dataDir, hostSessionId, mutator, options = {}) {
  const timeoutMs = options.timeoutMs ?? STATE_LOCK_TIMEOUT_MS;
  const allowCorruptReset = options.allowCorruptReset === true;
  const file = statePath(dataDir, hostSessionId);
  const lockPath = `${file}.lock`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return { ok: false, written: false, reason: "io_error", state: null };
  }
  if (!acquireLock(lockPath, timeoutMs)) {
    return { ok: false, written: false, reason: "lock_timeout", state: null };
  }
  try {
    const loaded = readStateDetail(dataDir, hostSessionId);
    if (!loaded.ok && !allowCorruptReset) {
      return { ok: false, written: false, reason: loaded.reason ?? "read_error", state: null };
    }
    const base = loaded.ok ? loaded.state : EMPTY();
    const next = mutator(base, { loadedOk: loaded.ok, missing: loaded.missing });
    if (next === null || next === undefined) {
      return { ok: true, written: false, state: base };
    }
    const normalized = parseState(next);
    if (!atomicWrite(file, normalized)) {
      return { ok: false, written: false, reason: "io_error", state: null };
    }
    return { ok: true, written: true, state: normalized };
  } finally {
    releaseLock(lockPath);
  }
}

/**
 * Isolate connection-scoped caches whenever the active engine URL, profile,
 * subject, or API key changes, while preserving global `/off` (`upload`),
 * `privacyGen`, `hadOffGap`, `prompts`, and `transcriptPath` across switches.
 */
export function ensureConnectionScope(dataDir, hostSessionId, config) {
  const nextKey = connectionKey(config);
  if (!nextKey) return { ok: true, switched: false, state: readState(dataDir, hostSessionId) };
  let switched = false;
  let paused = false;
  let notify = false;
  const res = mutateState(dataDir, hostSessionId, (cur) => {
    const decision = sessionBinding(cur, nextKey);
    if (decision === "pause") {
      paused = true;
      if (cur.targetPaused) return null;
      notify = true;
      return { ...cur, targetPaused:true, hadOffGap:true, protectHistory:true,
        privacyGen:(cur.privacyGen ?? 0) + 1 };
    }
    if (decision === "rotate") return { ...cur, targetPaused:undefined, connKey:nextKey };
    if (cur.targetPaused) return { ...cur, targetPaused:undefined };
    const applied = applyConnectionScope(cur, nextKey);
    if (!applied.changed) return null;
    switched = applied.switched;
    return applied.state;
  });
  return { ok: res.ok && !paused, switched, paused, notify, state: res.state ?? readState(dataDir, hostSessionId) };
}

/** Record which privacy generation and connection authorized (or denied) `turnId` at UserPromptSubmit. */
export function recordTurnAuth(dataDir, hostSessionId, turnId, { privacyGen, connKey, denied = false, protect = false }) {
  // Some hosts omit the turn id. A denied turn still creates a gap in
  // the transcript, but never invent an id that a later turn could reuse.
  if (!turnId && !denied) return { ok: true, written: false };
  return mutateState(dataDir, hostSessionId, (cur) => {
    if (!denied && (!cur.upload || (cur.privacyGen ?? 0) !== privacyGen ||
        cur.turnAuth?.[turnId]?.denied || (connKey && cur.connKey && cur.connKey !== connKey))) return null;
    const gap = denied ? {
      hadOffGap: true,
      ...(protect ? { protectHistory: true, privacyFloor: undefined } : {}),
    } : {};
    // Some hosts send Stop without an id. Never reuse the previous
    // prompt as fallback text after a private setup or denied turn.
    if (denied && protect && cur.prompts?._lastPrompt) {
      gap.prompts = { ...cur.prompts };
      for (const key of ["_lastPrompt", "_lastRecalledSig", "_lastGenerationId", "_lastTurnTs"]) delete gap.prompts[key];
    }
    if (!turnId) return { ...cur, ...gap };
    const auth = {
      ...(cur.turnAuth ?? {}),
      [turnId]: {
        privacyGen: privacyGen ?? cur.privacyGen ?? 0,
        ...(connKey ? { connKey } : {}),
        ...(denied ? { denied: true } : {}),
      },
    };
    const keys = Object.keys(auth);
    for (const stale of keys.slice(0, Math.max(0, keys.length - STATE_MAX_PROMPTS))) delete auth[stale];
    // A summary made after access returns can include a denied turn.
    // Use the same redaction as an explicit off/on gap.
    return { ...cur, turnAuth: auth, ...gap };
  });
}

export function writeState(dataDir, hostSessionId, state, options = {}) {
  const res = mutateState(dataDir, hostSessionId, () => state, { allowCorruptReset: true, ...options });
  return res.ok;
}

export function updateState(dataDir, hostSessionId, patch, options = {}) {
  const res = mutateState(dataDir, hostSessionId, (cur) => ({ ...cur, ...patch }), options);
  return res.state ?? { ...readState(dataDir, hostSessionId), ...patch };
}

/** True at most once per session: the caller may print a "memory is off" line. */
export function claimWarning(dataDir, hostSessionId) {
  let claimed = false;
  const res = mutateState(dataDir, hostSessionId, (cur) => {
    if (cur.warned) return null;
    claimed = true;
    return { ...cur, warned: true };
  });
  return res.ok && claimed;
}

/**
 * Record what the user actually typed this turn (Codex). Bounded: only the open
 * turns of one session, oldest evicted.
 */
export function rememberPrompt(dataDir, hostSessionId, turnId, prompt) {
  if (!turnId || typeof prompt !== "string" || prompt.trim() === "") return;
  mutateState(dataDir, hostSessionId, (cur) => {
    if (!cur.upload) return null;
    const prompts = { ...cur.prompts, [turnId]: prompt.slice(0, PROMPT_KEY_MAX_CHARS) };
    const keys = Object.keys(prompts);
    for (const stale of keys.slice(0, Math.max(0, keys.length - STATE_MAX_PROMPTS))) delete prompts[stale];
    return { ...cur, prompts };
  });
}

/** Sessions end without telling us; sweep the leftovers on SessionEnd, keeping switches & bindings. */
export function pruneState(dataDir, ttlDays = STATE_TTL_DAYS) {
  const dir = stateDir(dataDir);
  const cutoff = Date.now() - ttlDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (name.endsWith(".lock")) {
      tryReapDeadLock(path.join(dir, name));
      continue;
    }
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    const lockPath = `${file}.lock`;
    try {
      if (fs.statSync(file).mtimeMs >= cutoff) continue;
      if (!acquireLock(lockPath, 25)) continue;
      try {
        if (fs.statSync(file).mtimeMs >= cutoff) continue;
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch {
          continue; // corrupt state could hold upload: false; never prune blindly
        }
        if (!isValidDiskState(parsed)) continue; // structurally corrupt state must stay paused until explicit recovery
        const state = parseState(parsed);
        if (preserveSession(state)) continue;
        fs.unlinkSync(file);
        removed += 1;
      } finally {
        releaseLock(lockPath);
      }
    } catch { /* raced with another window; nothing to do */ }
  }
  return removed;
}

const SUBAGENT_CLAIM_TTL_MS = 5 * 60 * 1000;
const SUBAGENT_CLAIM_COLLIDED_TTL_MS = 5_000;
const SUBAGENT_CLAIM_EXPIRED_GRACE_MS = 24 * 60 * 60 * 1000;
const SUBAGENT_CLAIM_MAX_FILES = 256;

function canonicalJsonValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalJsonValue(value[key]);
  }
  return out;
}

function subagentArgsHash(args) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalJsonValue(args && typeof args === "object" ? args : {})))
    .digest("hex")
    .slice(0, 24);
}

function subagentClaimsDir(dataDir) {
  return path.join(dataDir, "subagent-calls");
}

function normalizeParentList(parentSession) {
  const list = Array.isArray(parentSession) ? parentSession : (parentSession ? [parentSession] : []);
  const clean = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) continue;
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      clean.push(trimmed);
    }
  }
  return clean.length ? clean : null;
}

function isClaimExpired(parsed, now) {
  const ts = Number(parsed?.ts ?? 0);
  if (!Number.isFinite(ts) || ts <= 0 || now - ts > SUBAGENT_CLAIM_TTL_MS) return true;
  if (parsed?.collidedAt !== undefined && parsed?.collidedAt !== null) {
    const cAt = Number(parsed.collidedAt);
    if (!Number.isFinite(cAt) || now - cAt > SUBAGENT_CLAIM_COLLIDED_TTL_MS) return true;
  }
  return false;
}

function isClaimPastRetention(parsed, now) {
  const ts = Number(parsed?.ts ?? 0);
  if (!Number.isFinite(ts) || ts <= 0 || now - ts > SUBAGENT_CLAIM_EXPIRED_GRACE_MS) return true;
  return false;
}

function readBridgeClaims(dir, now, maxFiles = SUBAGENT_CLAIM_MAX_FILES) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const active = [];
  const expired = [];
  for (const name of names) {
    const file = path.join(dir, name);
    const fileTs = Number(name.split("-")[0]);
    if (Number.isFinite(fileTs) && fileTs > 0 && now - fileTs > SUBAGENT_CLAIM_EXPIRED_GRACE_MS) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      continue;
    }
    if (isClaimPastRetention(parsed, now)) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      continue;
    }
    const entry = { name, file, parsed, expired: isClaimExpired(parsed, now) };
    if (entry.expired) expired.push(entry);
    else active.push(entry);
  }
  // Enforce the file cap by evicting expired tombstones before active claims.
  while (active.length + expired.length > maxFiles) {
    const oldest = expired.length ? expired.shift() : active.shift();
    try { fs.unlinkSync(oldest.file); } catch { /* ignore */ }
  }
  return [...active, ...expired].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Record a single-use handoff claim from PreToolUse to the MCP bridge carrying
 * the real host session ID, primary/subagent role, and any parent chain without
 * touching any session state file.
 */
export function recordSubagentBridgeCall(
  dataDir,
  {
    session = null,
    primary = false,
    tool,
    args = {},
    parentSession = null,
    hookEvent = null,
    dedupeFromEvent = null,
    dedupeMs = 0,
  } = {},
) {
  if (!dataDir || typeof tool !== "string" || !tool) return false;
  try {
    const dir = subagentClaimsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const claims = readBridgeClaims(dir, now);
    const argsHash = subagentArgsHash(args);
    const sid = typeof session === "string" && session.trim() ? session.trim() : null;
    const isPrimary = primary === true;
    const parents = isPrimary ? null : normalizeParentList(parentSession);
    const eventTag = typeof hookEvent === "string" && hookEvent.trim() ? hookEvent.trim() : null;
    if (dedupeMs > 0) {
      for (let i = claims.length - 1; i >= 0; i -= 1) {
        const entry = claims[i];
        if (entry.expired) continue;
        const parsed = entry.parsed;
        const ts = Number(parsed?.ts ?? 0);
        if (!Number.isFinite(ts) || now - ts > dedupeMs) break;
        if (dedupeFromEvent && parsed.hookEvent !== dedupeFromEvent) continue;
        if (
          parsed.tool === tool
          && parsed.argsHash === argsHash
          && (parsed.sid ?? null) === sid
          && Boolean(parsed.primary) === isPrimary
        ) {
          return true;
        }
      }
    }
    // Reserve one slot before writing so total files never exceed SUBAGENT_CLAIM_MAX_FILES.
    if (claims.length >= SUBAGENT_CLAIM_MAX_FILES) {
      readBridgeClaims(dir, now, SUBAGENT_CLAIM_MAX_FILES - 1);
    }
    const payload = {
      ts: now,
      sid,
      primary: isPrimary,
      tool,
      argsHash,
      parentSession: parents,
      ...(eventTag ? { hookEvent: eventTag } : {}),
    };
    const subMs = String(Number(process.hrtime.bigint() % 1_000_000_000n)).padStart(9, "0");
    const nonce = createHash("sha256")
      .update(`${now}:${subMs}:${process.pid}:${Math.random()}:${tool}:${argsHash}`)
      .digest("hex")
      .slice(0, 12);
    const file = path.join(dir, `${String(now).padStart(15, "0")}-${subMs}-${nonce}.json`);
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Atomically consume one matching unexpired PreToolUse handoff claim (newest
 * first). When active matching claims span multiple distinct sessions (on
 * metadata-free hosts) or mix primary and subagent roles (including shared
 * session-ID hosts), returns `ambiguous: true` and stamps `collidedAt` (5s
 * expiry). When only expired/collided tombstones match, consumes one tombstone
 * and returns `expired: true` so the bridge fails closed instead of falling
 * back to `state/unknown.json`.
 */
export function consumeSubagentBridgeCall(dataDir, { session = null, tool, args = {} } = {}) {
  if (!dataDir || typeof tool !== "string" || !tool) return null;
  const dir = subagentClaimsDir(dataDir);
  const now = Date.now();
  const claims = readBridgeClaims(dir, now);
  if (!claims.length) return null;
  const targetHash = subagentArgsHash(args);
  const targetSid = typeof session === "string" && session.trim() ? session.trim() : null;
  const activeMatches = [];
  const expiredMatches = [];
  for (let i = claims.length - 1; i >= 0; i -= 1) {
    const entry = claims[i];
    const parsed = entry.parsed;
    if (parsed.tool !== tool || parsed.argsHash !== targetHash) continue;
    if (targetSid && parsed.sid !== targetSid) continue;
    if (entry.expired) expiredMatches.push(entry);
    else activeMatches.push(entry);
  }
  if (activeMatches.length > 1) {
    const distinctSids = new Set(activeMatches.map((m) => m.parsed.sid ?? "").filter(Boolean));
    const hasSubagent = activeMatches.some((m) => m.parsed.primary !== true);
    const hasPrimary = activeMatches.some((m) => m.parsed.primary === true);
    if ((!targetSid && distinctSids.size > 1) || (hasSubagent && hasPrimary)) {
      // Stamp collidedAt so both concurrent peers observe the collision while
      // preventing stale claims from blocking retries for the full 5-minute TTL.
      for (const m of activeMatches) {
        if (!m.parsed.collidedAt) {
          try {
            const tmp = `${m.file}.col.${process.pid}`;
            fs.writeFileSync(tmp, JSON.stringify({ ...m.parsed, collidedAt: now }), { mode: 0o600 });
            fs.renameSync(tmp, m.file);
          } catch { /* ignore */ }
        }
      }
      return {
        matched: true,
        ambiguous: true,
        expired: false,
        hasSubagent,
        primary: !hasSubagent,
        session: null,
        parentSession: null,
      };
    }
  }
  for (const { file, parsed } of activeMatches) {
    try {
      fs.unlinkSync(file);
      return {
        matched: true,
        ambiguous: false,
        expired: false,
        primary: parsed.primary === true,
        session: typeof parsed.sid === "string" && parsed.sid.trim() ? parsed.sid.trim() : null,
        parentSession: parsed.primary === true ? null : normalizeParentList(parsed.parentSession),
      };
    } catch {
      // Another concurrent bridge call claimed this entry first; try next match.
    }
  }
  for (const { file } of expiredMatches) {
    try {
      fs.unlinkSync(file);
      return {
        matched: true,
        ambiguous: false,
        expired: true,
        primary: false,
        session: null,
        parentSession: null,
      };
    } catch {
      // Already consumed by a concurrent delayed peer; try next expired match.
    }
  }
  return null;
}

// Only the primary input hook can register the initiating host/session.
// No connection link, transcript or user prompt is stored in this directory.
export function importMarker(config, host, id, marker) {
  if (!config?.dataDir || typeof id!=="string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const dir=path.join(config.dataDir, "project-imports",host);
  const file=path.join(dir,id+".json");
  if (marker) {
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    if (!atomicWrite(file,marker)) throw new Error("Could not persist the import binding.");
    return marker;
  }
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file,"utf8"));
}

// No wait: concurrent hooks must not delay the user's current task.
export async function withImportMarker(config, host, id, action) {
  if (!config?.dataDir || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
  const lock = path.join(config.dataDir, "project-imports", host, id + ".lock");
  if (!acquireLock(lock, 0)) return;
  try {
    const marker = importMarker(config, host, id);
    if (marker) return await action(marker);
  } finally {
    releaseLock(lock);
  }
}

export function pendingProjectImports(config,host,session,project) {
  const dir=path.join(config.dataDir,"project-imports",host);
  if (!fs.existsSync(dir)) return [];
  const fingerprint=createHash("sha256").update(connectionKey(config)).digest("hex");
  const matches=[];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const id=name.slice(0,-5);
    try {
      const m = importMarker(config, host, id);
      if (!m || m.fingerprint !== fingerprint || m.expires <= Date.now()) continue;
      if (project ? (m.project === project && m.uploadFailed) : (m.ready && m.session === session))
        matches.push({ ...m, id });
    } catch {
      // A damaged marker must not hide results from other batches.
    }
  }
  return matches;
}
