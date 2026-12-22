/** Replay an approved, unchanged snapshot through the same writer as the live sync command. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readQwenSnapshot } from "./qwenwork.mjs";
import { readWorkBuddySnapshot } from "./workbuddy.mjs";
import { adapters } from "./adapters.mjs";
import { hosts, rows, stamp, within } from "./catalog.mjs";
import {
  readCursorSnapshot,
  readDshSnapshot,
  readHermesControlState,
  readHermesSnapshot,
  readOpenCodeSnapshot,
  readPiSnapshot,
} from "./sources.mjs";
import { loadConfig } from "../../claude-code/hooks/scripts/lib/config.js";
import { sameIdentity } from "../../claude-code/hooks/scripts/lib/connection-policy.js";
import { createClient, deadline, describeError } from "../../claude-code/hooks/scripts/lib/everos.js";
import { parseCommand } from "../../claude-code/hooks/scripts/lib/command-input.js";
import { applyConnectionScope, connectionKey, readStateDetail } from "../../claude-code/hooks/scripts/lib/state.js";

const hostDirs = {
  "claude-code": "claude",
  codex: "codex",
  antigravity: "agy",
  pi: "pi",
  opencode: "opencode",
  dsh: "dsh",
  hermes: "hermes",
  cursor: "cursor",
  workbuddy: "workbuddy",
  qwenwork: "qwenwork",
};

/** Check the connection once before starting a potentially long batch. */
export async function verifyDestination(config) {
  const client = createClient({
    ...config,
    fetchImpl: (url, options) => fetch(url, { ...options, redirect: "error" }),
  });
  const me = await client.identity(deadline(10000)).catch(error => {
    throw new Error("Could not verify your EverOS identity. " + describeError(error));
  });
  if (!sameIdentity(config, me)) {
    throw new Error("The engine did not confirm this profile's personal identity. Check your connection.");
  }
  return me;
}

export function localState(item, config, { allowProject = false, sourceRoots = hosts } = {}) {
  const { id, host } = item;
  const desktop = host === "workbuddy" || host === "qwenwork";
  if (desktop && item.off) return { blocked: "transcript contains an off command" };
  let hermesBound = null;
  let hermesControlStamp = null;
  let hermesAliases = null;
  // The desktop hook ID may differ from a pre-install database ID.
  let stateIds = host === "qwenwork" && item.nativeId && item.nativeId !== id
    ? [id, item.nativeId] : [id];
  let lineageIds = new Set(stateIds);
  if (host === "hermes") {
    const ctrl = readHermesControlState(item, config, allowProject);
    if (ctrl.blocked) return { blocked: ctrl.blocked };
    hermesBound = ctrl.bound;
    hermesControlStamp = ctrl.controlStamp ?? null;
    hermesAliases = ctrl.aliases ?? null;
    const lin = Array.isArray(ctrl.lineage) && ctrl.lineage.length ? ctrl.lineage : [id];
    const desc = Array.isArray(ctrl.descendants) ? ctrl.descendants : [];
    lineageIds = new Set(lin);
    stateIds = [...new Set([...lin, ...desc])];
  }
  const dirs = [];
  if (process.env.EVEROS_SYNC_STATE_DIR && hostDirs[host]) {
    dirs.push(path.join(process.env.EVEROS_SYNC_STATE_DIR, hostDirs[host]));
  }
  if ((!allowProject || config.assistant === host) && (process.env.CLAUDE_PLUGIN_DATA || process.env.PLUGIN_DATA)) {
    dirs.push(config.dataDir);
  }
  const explicit = dirs[0];
  if ((host === "claude-code" || host === "codex") && typeof sourceRoots[host] === "string") {
    dirs.push(path.join(sourceRoots[host], "plugins", "data", "everos-everos2"));
  }
  dirs.push(path.join(os.homedir(), ".everos2", "plugins", host));
  const key = connectionKey(config);
  let chosen;
  let chainJsPersonal = false;
  for (const dataDir of new Set(dirs)) {
    for (const sid of stateIds) {
      const detail = readStateDetail(dataDir, sid);
      if (!detail.ok) return { blocked: "unreadable privacy state" };
      if (detail.missing) continue;
      if (host === "qwenwork" && sid !== id) return { blocked: "QwenWork session has a previous local binding" };
      if ((detail.state.connKey && detail.state.connKey !== key) ||
          Object.keys(detail.state.savedConnections ?? {}).length ||
          Object.values(detail.state.turnAuth ?? {}).some(turn => turn.connKey && turn.connKey !== key)) {
        return { blocked: "session belongs to another connection or spans connections" };
      }
      const { state } = applyConnectionScope(detail.state, key);
      if (desktop && (state.protectHistory || Object.values(state.turnAuth ?? {}).some(turn => turn.denied))) {
        return { blocked: "Desktop session contains restricted turns" };
      }
      if (!state.upload || state.hadOffGap) return { blocked: "upload off or private interval" };
      if (!allowProject && lineageIds.has(sid) && [state, detail.state].some(s => s.destination === "project" || s.boundProject || s.project)) {
        return { blocked: "project session" };
      }
      if (sid !== id) {
        if ([state, detail.state].some(s => s.destination === "personal")) chainJsPersonal = true;
        continue;
      }
      if (!chosen && (!explicit || explicit === dataDir)) chosen = { dataDir, state };
    }
  }
  const resolved = chosen ?? { dataDir: dirs[0], state: {} };
  let mergedState = resolved.state;
  const jsProject = mergedState.destination === "project" || Boolean(mergedState.boundProject) || Boolean(mergedState.project);
  if (chainJsPersonal || (desktop && item.personal)) {
    if (jsProject || hermesBound?.destination === "project") {
      return { blocked: "conflicting session destination" };
    }
    mergedState = { ...mergedState, destination: "personal" };
  }
  if (hermesBound) {
    if (hermesBound.destination === "personal") {
      if (jsProject) return { blocked: "conflicting session destination" };
      mergedState = { ...mergedState, ...hermesBound };
    } else if (hermesBound.destination === "project") {
      if (mergedState.destination === "personal") return { blocked: "conflicting session destination" };
      if (!mergedState.destination || mergedState.destination === "auto") {
        mergedState = { ...mergedState, ...hermesBound };
      }
    } else if (hermesBound.engineSessionId && !mergedState.engineSessionId) {
      mergedState = { ...mergedState, engineSessionId: hermesBound.engineSessionId };
    }
  }
  return {
    ...resolved,
    state: mergedState,
    ...(hermesControlStamp !== null ? { hermesControlStamp } : {}),
    ...(hermesAliases ? { hermesAliases } : {}),
  };
}

function userText(row) {
  if (row.type === "USER_INPUT") {
    return String(row.content ?? "").match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i)?.[1] ?? row.content;
  }
  const msg = row.type === "response_item" ? row.payload : row.message;
  if (msg?.role !== "user" && row.type !== "user") return "";
  if (!msg) return "";
  return Array.isArray(msg.content) ? msg.content.map(b => b.text ?? "").join("\n") : msg.content;
}

export async function readSnapshot(item, workspace, transcript) {
  if (stamp(item) !== item.stamp) throw new Error("Transcript changed after preview. List it again.");
  if (item.host === "workbuddy" || item.host === "qwenwork") {
    const scan = item.host === "workbuddy" ? readWorkBuddySnapshot(item, workspace) : readQwenSnapshot(item, workspace);
    if (stamp(item) !== item.stamp) throw new Error("Transcript changed during sync. List it again.");
    return scan;
  }
  if (item.host === "pi" || item.host === "opencode" || item.host === "dsh" || item.host === "hermes" || item.host === "cursor") {
    let scan;
    if (item.host === "pi") scan = readPiSnapshot(item, workspace);
    else if (item.host === "opencode") scan = readOpenCodeSnapshot(item, workspace);
    else if (item.host === "dsh") scan = readDshSnapshot(item, workspace);
    else if (item.host === "hermes") scan = readHermesSnapshot(item, workspace);
    else scan = await readCursorSnapshot(item, workspace);
    if (stamp(item) !== item.stamp) throw new Error("Transcript changed during sync. List it again.");
    return scan;
  }

  const agy = item.host === "antigravity";
  const entries = [];
  const ino = fs.statSync(item.file).ino;
  let fileId;
  // Check for an off command even after a host reinstall lost the switch file.
  // Normal transcript readers deliberately strip those control messages.
  for await (const row of rows(item.file, line => { fileId = transcript.fileIdentity?.(ino, line); })) {
    const text = userText(row);
    if (text && parseCommand(text)?.name === "off") return null;
    if (agy) continue;
    if (row.type === "session_meta" && !within(workspace, row.payload?.cwd)) {
      throw new Error("Contains history from a different workspace.");
    }
    if (item.host === "claude-code" && !row.isSidechain && row.cwd && row.cwd !== item.cwd && !within(workspace, row.cwd)) {
      throw new Error("Contains history from a different workspace.");
    }
    // Older Claude logs have no promptSource. Accept plain user text only,
    // excluding synthetic, compact-summary and tool-result carriers.
    if (row.type === "user" && !row.promptSource && !row.isMeta && !row.isCompactSummary &&
        row.message?.role === "user" && typeof text === "string" && text.trim() &&
        !text.trimStart().startsWith("<") && !row.toolUseResult) {
      row.promptSource = "typed";
    }
    entries.push(row);
  }
  if (agy && path.basename(item.file) === "transcript.jsonl") {
    const full = path.join(path.dirname(item.file), "transcript_full.jsonl");
    if (fs.existsSync(full)) {
      for await (const row of rows(full)) {
        if (row.type === "USER_INPUT" && parseCommand(userText(row))?.name === "off") return null;
      }
    }
  }
  const scan = agy ? await transcript.scanCompactions(item.file) : transcript.scanTranscript(entries);
  if (!agy) Object.assign(scan, { ino, fileId });
  if (stamp(item) !== item.stamp) throw new Error("Transcript changed during sync. List it again.");
  return scan;
}

export async function transfer(item, workspace, config) {
  const { host, id } = item;
  const adapter = adapters[host];
  if (!adapter) throw new Error(`Unsupported host: ${host}`);
  const { transcript, lockPersonal, syncHistory, seal } = adapter;
  const { dataDir, state, blocked, hermesControlStamp, hermesAliases } = localState(item, config);
  if (blocked) return { skipped: blocked };
  const scan = await readSnapshot(item, workspace, transcript);
  if (!scan) return { skipped: "transcript contains an off command" };
  if (!scan.events.some(e => e.kind === "segment")) return { skipped: "no conversational turns" };

  // A long CLI import has no hook deadline. Bound each request and put
  // extraction behind interactive writes in the engine's queue.
  const active = { ...config, dataDir };
  let failure;
  const client = createClient({
    ...active,
    async fetchImpl(url, options) {
      const latest = localState(item, active);
      if (latest.blocked || latest.dataDir !== dataDir ||
          (latest.hermesControlStamp ?? null) !== (hermesControlStamp ?? null)) {
        throw new Error("Upload state changed");
      }
      if (url.endsWith("/memories/add")) options.headers["X-Priority"] = "low";
      const response = await fetch(url, { ...options, signal: deadline(60000), redirect: "error" });
      if (url.endsWith("/memories/add") && !response.ok) failure = "HTTP " + response.status;
      return response;
    },
  });
  const generation = state.privacyGen ?? 0;
  const debug = () => {};
  try {
    const lockConfig = host === "hermes" && state.engineSessionId
      ? { ...active, engineSessionId: state.engineSessionId }
      : active;
    const refused = await lockPersonal(client, id, lockConfig, undefined, generation);
    if (refused) return { skipped: refused };
    let sent;
    const result = await syncHistory(client, id, { cwd: item.cwd, transcript_path: item.file }, {
      config: active, debug, snapshot: scan, hermesAliases, onSynced: n => { sent = n; },
    }, undefined, generation + 1, null);
    if (sent === 0) return { skipped: "no messages to sync" };
    if (!sent) throw new Error(failure ? result + " (" + failure + ")" : result);
    const latest = readStateDetail(dataDir, id);
    if (!latest.ok || !latest.state.upload || latest.state.privacyGen !== generation + 1 ||
      latest.state.connKey !== connectionKey(active) || latest.state.destination !== "personal") {
      throw new Error("Session changed before closing. Retry the sync.");
    }
    if (!await seal(client, { hostSessionId: id, dataDir, debug })) {
      throw new Error("Could not confirm session closure. Retry the sync.");
    }
    return { sent };
  } catch (error) {
    throw new Error(describeError(error));
  }
}

export { loadConfig };
