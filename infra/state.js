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
 *   unreadable state file fails CLOSED (`upload: false`) so hooks and MCP tools
 *   never leak a session that may have been switched off; explicit `/everos:off`
 *   or `/everos:on` can reset a damaged file.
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
 * (fails CLOSED with `upload: false` so hooks and MCP tools pause sending until
 * recovered).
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
export function recordTurnAuth(dataDir, hostSessionId, turnId, { privacyGen, connKey, denied = false, protect = false, allowRead = false }) {
  // Some hosts omit the turn id. A denied turn still creates a gap in
  // the transcript, but never invent an id that a later turn could reuse.
  if (!turnId && !denied) return { ok: true, written: false };
  return mutateState(dataDir, hostSessionId, (cur) => {
    if (!denied && (!cur.upload || (cur.privacyGen ?? 0) !== privacyGen ||
        cur.turnAuth?.[turnId]?.denied || (connKey && cur.connKey && cur.connKey !== connKey))) return null;
    const gap = denied ? {
      hadOffGap: true,
      requestedRead: cur.paused && allowRead && !cur.upload && typeof turnId === "string" && turnId.trim() ? turnId : undefined,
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
