import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { PROMPT_KEY_MAX_CHARS, STATE_MAX_PROMPTS, STATE_TTL_DAYS } from "./constants.js";

/**
 * Per host session, under the data directory. Never the memory itself; apart
 * from the user's upload switch and destination, a cache: losing it costs a repeated warning or a
 * skipped seal (the engine extracts a session that goes quiet anyway), never a
 * message (the engine dedupes on `message_id`).
 *
 * - wrote:   messages were written since the last seal, so a seal has something to end
 * - warned:  the session's one "memory is off" line has been shown
 * - recalls: recalls so far, for the profile cadence
 * - prompts: turn_id -> what the user typed (Codex; see capture.js there)
 * - upload:  false once the user switched upload off for this session (see
 *            commands.js): no hook and no memory tool sends anything of it
 * - project: where the session goes, as last learned: {id, name}, null (no
 *            project), absent (not known yet)
 * - destination: auto (resolve anchors), personal, or project (boundProject);
 *                independent of upload and never inferred from cached project
 * - engineSessionId: permanent replacement after the engine purges a session id
 * - boundProject: explicit {id, name} chosen by sync; persists across resumes
 * - transcriptPath: latest path reported by the host, for sync without a path
 * - intent:  the session's first request, told to the team as what it works on
 * - live:    the engine's answer to the last activity report (activity.js):
 *            who else changes the same files, the tasks it looks like
 * - liveShown: which of those answers the agent was last told, so a recall
 *            tells it again only when it changed
 *
 * A lost switch would turn upload back on, so a file that holds one is never
 * pruned.
 */
const EMPTY = () => ({ wrote: false, warned: false, recalls: 0, prompts: {}, upload: true, destination: "auto" });

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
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

function parseState(raw) {
  const bound = isPlainObject(raw?.boundProject) && typeof raw.boundProject.id === "string" && raw.boundProject.id.trim();
  const destination = ["auto", "personal", "project"].includes(raw?.destination)
    ? raw.destination : raw?.destination === undefined && bound ? "project" : "auto";
  return {
    wrote: raw?.wrote === true,
    warned: raw?.warned === true,
    recalls: Number.isInteger(raw?.recalls) && raw.recalls >= 0 ? raw.recalls : 0,
    prompts: isPlainObject(raw?.prompts) ? raw.prompts : {},
    upload: raw?.upload !== false,
    destination,
    ...(destination === "personal" && raw?.personalConfirmed === true ? { personalConfirmed: true } : {}),
    ...(typeof raw?.engineSessionId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(raw.engineSessionId)
      ? { engineSessionId: raw.engineSessionId } : {}),
    ...(bound
      ? { boundProject: { id: raw.boundProject.id, name: String(raw.boundProject.name ?? raw.boundProject.id) } }
      : {}),
    ...(typeof raw?.transcriptPath === "string" && raw.transcriptPath ? { transcriptPath: raw.transcriptPath } : {}),
    ...(typeof raw?.intent === "string" && raw.intent ? { intent: raw.intent } : {}),
    ...(isPlainObject(raw?.live) ? { live: raw.live } : {}),
    ...(typeof raw?.liveShown === "string" ? { liveShown: raw.liveShown } : {}),
    ...(raw?.project === null || (isPlainObject(raw?.project) && typeof raw.project.id === "string")
      ? { project: raw.project && { id: raw.project.id, name: String(raw.project.name ?? raw.project.id) } }
      : {}),
  };
}

const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 500;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(SLEEP_ARR, 0, 0, ms);
}

/**
 * Serialize state writes across concurrent hook processes. Never runs `fn`
 * unlocked: if lock acquisition fails or times out, `onBusy()` runs instead
 * so a stale snapshot can never overwrite an explicit `/everos:off` setting.
 */
function withStateLock(file, fn, onBusy) {
  const lockFile = `${file}.lock`;
  let acquired = false;
  const deadline = Date.now() + LOCK_WAIT_MS;
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { return onBusy(); }
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") return onBusy();
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lockFile);
      } catch { /* raced */ }
      sleepMs(5);
    }
  }
  if (!acquired) return onBusy();
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

export function readState(dataDir, hostSessionId) {
  try {
    return parseState(JSON.parse(fs.readFileSync(statePath(dataDir, hostSessionId), "utf8")));
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return EMPTY();
    // Existing state file is unreadable or corrupt: fail-closed so an explicit
    // /everos:off or /everos:personal setting is never silently reverted to upload:true.
    return { ...EMPTY(), upload: false, destination: "personal" };
  }
}

function writeStateUnlocked(file, state) {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
    return true;
  } catch {
    try { fs.unlinkSync(temp); } catch { /* no temporary file to remove */ }
    return false;
  }
}

/**
 * Write via a locked temporary file and rename, so concurrent hooks never
 * clobber `/everos:off` or leave a half-written document. Returns false when
 * the directory is unwritable or the lock cannot be acquired.
 */
export function writeState(dataDir, hostSessionId, state) {
  const file = statePath(dataDir, hostSessionId);
  return withStateLock(file, () => writeStateUnlocked(file, state), () => false);
}

export function updateState(dataDir, hostSessionId, patch) {
  const file = statePath(dataDir, hostSessionId);
  return withStateLock(
    file,
    () => {
      const next = { ...readState(dataDir, hostSessionId), ...patch };
      writeStateUnlocked(file, next);
      return next;
    },
    () => readState(dataDir, hostSessionId),
  );
}

/** True at most once per session: the caller may print a "memory is off" line. */
export function claimWarning(dataDir, hostSessionId) {
  const file = statePath(dataDir, hostSessionId);
  return withStateLock(
    file,
    () => {
      const state = readState(dataDir, hostSessionId);
      if (state.warned) return false;
      return writeStateUnlocked(file, { ...state, warned: true });
    },
    () => false,
  );
}

/**
 * Record what the user actually typed this turn (Codex). UserPromptSubmit is
 * handed `prompt` verbatim; the transcript is not so clear, because Codex posts
 * its own scaffolding as role:"user" items stamped with the same turn_id.
 * Bounded: only the open turns of one session, oldest evicted.
 */
export function rememberPrompt(dataDir, hostSessionId, turnId, prompt) {
  if (!turnId || typeof prompt !== "string" || prompt.trim() === "") return;
  const file = statePath(dataDir, hostSessionId);
  withStateLock(
    file,
    () => {
      const state = readState(dataDir, hostSessionId);
      const prompts = { ...state.prompts, [turnId]: prompt.slice(0, PROMPT_KEY_MAX_CHARS) };
      const keys = Object.keys(prompts);
      for (const stale of keys.slice(0, Math.max(0, keys.length - STATE_MAX_PROMPTS))) delete prompts[stale];
      writeStateUnlocked(file, { ...state, prompts });
    },
    () => {},
  );
}

/** Sessions end without telling us; sweep the leftovers on SessionEnd, keeping a user's switch. */
export function pruneState(dataDir, ttlDays = STATE_TTL_DAYS) {
  const dir = stateDir(dataDir);
  const cutoff = Date.now() - ttlDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs >= cutoff) continue;
      let state;
      try {
        state = parseState(JSON.parse(fs.readFileSync(file, "utf8")));
      } catch {
        // Corrupt or unreadable state file must fail-closed; never prune it away.
        continue;
      }
      if (!state.upload || state.destination === "personal" || Boolean(state.boundProject) || state.engineSessionId) continue;
      fs.unlinkSync(file);
      removed += 1;
    } catch { /* raced with another window; nothing to do */ }
  }
  return removed;
}
