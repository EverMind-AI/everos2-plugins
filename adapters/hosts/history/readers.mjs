// Normalize persisted host facts before applying shared privacy checks.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readQwenSnapshot } from "../qwenwork/history.mjs";
import { readWorkBuddySnapshot } from "../workbuddy/history.mjs";
import { hosts as bindings, historyReaderFor } from "../../../build/plugin-registry.mjs";
import { hostDirs } from "./locations.mjs";
import { hosts, rows, stamp, within } from "./catalog.mjs";
import { blocksReplay } from "../../../core/tools/command-input.js";
import { includesCredential } from "#everos/credentials";
import {
  readCursorSnapshot,
  readDshSnapshot,
  readHermesControlState,
  readHermesSnapshot,
  readOpenCodeSnapshot,
  readPiSnapshot,
} from "./sources.mjs";

import { readDoubaoSnapshot } from "../doubaowork/history.mjs";

const snapshots = {
  doubaowork: readDoubaoSnapshot,
  pi: readPiSnapshot, opencode: readOpenCodeSnapshot, dsh: readDshSnapshot,
  hermes: readHermesSnapshot, cursor: readCursorSnapshot,
  workbuddy: readWorkBuddySnapshot, qwenwork: readQwenSnapshot,
};

export function sourceState(item, config, allowProject, sourceRoots = hosts) {
  const reader = historyReaderFor(item.host);
  if (!Object.hasOwn(hostDirs, reader)) throw new Error("History import is unavailable for this assistant.");
  const { host } = item;
  const control = host === "hermes" ? readHermesControlState(item, config, allowProject) : {};
  if (control.blocked) return control;
  if (reader === "doubaowork") control.noLiveReplay = true;
  if (["workbuddy", "qwenwork", "doubaowork"].includes(reader)) {
    if (item.off) return { blocked: "transcript contains an off command" };
    control.personal = item.personal;
    control.checkRestrictedTurns = true;
    if (reader === "qwenwork" && item.nativeId && item.nativeId !== item.id) {
      control.alternateId = item.nativeId;
    }
  }
  const dirs = [];
  if (process.env.EVEROS_SYNC_STATE_DIR) {
    dirs.push(path.join(process.env.EVEROS_SYNC_STATE_DIR, hostDirs[host] ?? host));
  }
  if ((!allowProject || config.assistant === host) && (process.env.CLAUDE_PLUGIN_DATA || process.env.PLUGIN_DATA)) {
    dirs.push(config.dataDir);
  }
  const explicit = dirs[0];
  if ((reader === "claude-code" || reader === "codex") && typeof sourceRoots[host] === "string") {
    dirs.push(path.join(sourceRoots[host], "plugins", "data", "everos-everos2"));
  }
  dirs.push(path.join(os.homedir(), ".everos2", "plugins", host));
  return { dirs, explicit, control };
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

export async function readSnapshot(item, workspace, transcript, verifyDirectory) {
  const reader = historyReaderFor(item.host);
  if (!Object.hasOwn(hostDirs, reader)) throw new Error("History import is unavailable for this assistant.");
  if (stamp(item) !== item.stamp) throw new Error("Transcript changed after preview. List it again.");
  if (Object.hasOwn(snapshots, reader)) {
    if (verifyDirectory && item.workspaces?.some(cwd => !within(workspace, cwd) || !verifyDirectory(cwd))) {
      if (workspace instanceof Set) return null;
      throw new Error("Conversation spans another project.");
    }
    const scan = await snapshots[reader](item, workspace, { filterSetup: !!bindings[item.host]?.filterSetup });
    if (stamp(item) !== item.stamp) throw new Error("Transcript changed during sync. List it again.");
    return scan;
  }

  const agy = reader === "antigravity";
  const entries = [];
  const ino = fs.statSync(item.file).ino;
  let fileId;
  // Check for an off command even after a host reinstall lost the switch file.
  // Normal transcript readers deliberately strip those control messages.
  for await (const row of rows(item.file, line => { fileId = transcript.fileIdentity?.(ino, line); })) {
    const text = userText(row);
    if (text && blocksReplay(text)) return null;
    if (verifyDirectory) {
      // A later turn can move into an unrelated Git checkout nested under the
      // first one. Check structured metadata before conversion drops it.
      const cwd = row.type === "turn_context" || row.type === "session_meta" ? row.payload?.cwd : row.cwd;
      if (cwd && cwd !== item.cwd && (!within(workspace, cwd) || !verifyDirectory(cwd))) {
        // Drop the entire mixed session. After approval its absence also
        // invalidates the manifest, so a partial replacement cannot upload.
        if (workspace instanceof Set) return null;
        throw new Error("Conversation spans another project.");
      }
      if (text && includesCredential(text)) throw new Error("Private setup conversation.");
    }
    if (agy) continue;
    if (row.type === "session_meta" && !within(workspace, row.payload?.cwd)) {
      throw new Error("Contains history from a different workspace.");
    }
    if (reader === "claude-code" && !row.isSidechain && row.cwd && row.cwd !== item.cwd && !within(workspace, row.cwd)) {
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
        if (row.type === "USER_INPUT" && blocksReplay(userText(row))) return null;
      }
    }
  }
  const scan = agy ? await transcript.scanCompactions(item.file) : transcript.scanTranscript(entries);
  if (!agy) Object.assign(scan, { ino, fileId });
  if (stamp(item) !== item.stamp) throw new Error("Transcript changed during sync. List it again.");
  return scan;
}
