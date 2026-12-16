/** Replay an approved, unchanged snapshot through the same writer as the live sync command. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hosts, rows, stamp, within } from "./catalog.mjs";
import { loadConfig } from "../../claude-code/hooks/scripts/lib/config.js";
import { createClient, deadline, describeError } from "../../claude-code/hooks/scripts/lib/everos.js";
import { parseCommand } from "../../claude-code/hooks/scripts/lib/command-input.js";
import { applyConnectionScope, connectionKey, readStateDetail } from "../../claude-code/hooks/scripts/lib/state.js";

const hostDirs = { "claude-code": "claude", codex: "codex", antigravity: "agy" };

/** Check the connection once before starting a potentially long batch. */
export async function verifyDestination(config) {
  const client = createClient({
    ...config,
    fetchImpl: (url, options) => fetch(url, { ...options, redirect: "error" }),
  });
  const me = await client.me(deadline(10000)).catch(error => {
    throw new Error("Cannot verify personal space: " + describeError(error));
  });
  if (!me?.subject?.id || (config.subject && me.subject.id !== config.subject)) {
    throw new Error("The engine did not confirm this profile's personal identity. Check your connection.");
  }
  return me;
}

export function localState(item, config, { allowProject = false, sourceRoots = hosts } = {}) {
  const { id, host } = item;
  const dirs = [];
  if (process.env.EVEROS_SYNC_STATE_DIR) dirs.push(path.join(process.env.EVEROS_SYNC_STATE_DIR, hostDirs[host]));
  if ((!allowProject || config.assistant === host) && (process.env.CLAUDE_PLUGIN_DATA || process.env.PLUGIN_DATA)) dirs.push(config.dataDir);
  const explicit = dirs[0];
  if (host !== "antigravity" && sourceRoots[host]) dirs.push(path.join(sourceRoots[host], "plugins", "data", "everos-everos2"));
  dirs.push(path.join(os.homedir(), ".everos2", "plugins", host));
  const key = connectionKey(config);
  let chosen;
  for (const dataDir of new Set(dirs)) {
    const detail = readStateDetail(dataDir, id);
    if (!detail.ok) return { blocked: "unreadable privacy state" };
    if (detail.missing) continue;
    const { state } = applyConnectionScope(detail.state, key);
    if (!state.upload || state.hadOffGap) return { blocked: "upload off or private interval" };
    if (!allowProject && [state, detail.state].some(s => s.destination === "project" || s.boundProject || s.project)) {
      return { blocked: "project session" };
    }
    if (!chosen && (!explicit || explicit === dataDir)) chosen = { dataDir, state };
  }
  return chosen ?? { dataDir: dirs[0], state: {} };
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
  if (stamp(item.file) !== item.stamp) throw new Error("Transcript changed after preview. List it again.");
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
  if (stamp(item.file) !== item.stamp) throw new Error("Transcript changed during sync. List it again.");
  return scan;
}

export async function transfer(item, workspace, config) {
  const { host, id } = item;
  const lib = "../../" + host + "/hooks/scripts/lib/";
  const [transcript, { lockPersonal }, { syncHistory }, { seal }] = await Promise.all(
    ["transcript", "commands", "sync-history", "session"].map(name => import(lib + name + ".js")),
  );
  const { dataDir, state, blocked } = localState(item, config);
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
      if (latest.blocked || latest.dataDir !== dataDir) throw new Error("Upload state changed");
      if (url.endsWith("/memories/add")) options.headers["X-Priority"] = "low";
      const response = await fetch(url, { ...options, signal: deadline(60000), redirect: "error" });
      if (url.endsWith("/memories/add") && !response.ok) failure = "HTTP " + response.status;
      return response;
    },
  });
  const generation = state.privacyGen ?? 0;
  const debug = () => {};
  try {
    const refused = await lockPersonal(client, id, active, undefined, generation);
    if (refused) return { skipped: refused };
    let sent;
    const result = await syncHistory(client, id, { cwd: item.cwd, transcript_path: item.file }, {
      config: active, debug, snapshot: scan, onSynced: n => { sent = n; },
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
