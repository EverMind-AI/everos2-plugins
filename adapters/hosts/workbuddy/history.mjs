/** WorkBuddy logs use a directory label, but only the recorded cwd proves scope. */
import { readFileSync, statSync as logStat } from "node:fs";
import { basename as logName, resolve as resolveDir } from "node:path";
import { parseHistoryCommand } from "../../../core/tools/command-input.js";
import { parseTranscript, userText } from "./transcript.js";
import {
  buildScanFromRaw, extractText, fileIdentity, parseTimestampMs, stripInjectedEverosContext,
} from "./shared.js";
import { validPathId, within } from "../history/sources.mjs";

function inspectSession(file, workspace) {
  const id = logName(file, ".jsonl");
  if (!validPathId(id)) throw new Error("Invalid WorkBuddy session ID.");
  const dirs = new Set();
  let last = 0;
  let off = false;
  let personal = false;
  function inspect(row) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Malformed WorkBuddy transcript.");
    if (!["message", "function_call", "function_call_result"].includes(row.type)) return;
    if (row.isSidechain === true) return;
    if (row.sessionId !== id) throw new Error("WorkBuddy session identity changed.");
    const user = row.type === "message" && row.role === "user";
    if (user || row.cwd != null) {
      if (!dirs.has(row.cwd) && (!within(workspace, row.cwd) || resolveDir(row.cwd) === "/")) {
        throw new Error("WorkBuddy session spans another workspace.");
      }
      if (user) dirs.add(row.cwd);
    }
    if (row.type !== "message" || !["user", "assistant"].includes(row.role)) return;
    const ts = parseTimestampMs(row.timestamp);
    if (!ts || !Number.isFinite(new Date(ts).getTime())) throw new Error("Invalid WorkBuddy timestamp.");
    last = Math.max(last, ts);
    if (user) {
      const prompt = stripInjectedEverosContext(userText(extractText(row.content)));
      const cmd = parseHistoryCommand(prompt);
      if (cmd?.name === "off" || cmd?.name === "pause") off = true;
      if (cmd?.name === "personal" || cmd?.personal) personal = true;
    }
  }
  function metadata() {
    if (!dirs.size) return null;
    const workspaces = [...dirs];
    return { id, cwd: workspaces[0], workspaces, time: new Date(last).toISOString(), off, personal };
  }
  return { inspect, metadata };
}

export async function workBuddyMetadata(file, workspace, entries) {
  const session = inspectSession(file, workspace);
  for await (const row of entries) {
    if (row?.isSidechain === true) continue;
    if (row?.type === "message" && row.role === "user" && !within(workspace, row.cwd)) return null;
    session.inspect(row);
  }
  return session.metadata();
}

export function readWorkBuddySnapshot(item, workspace, { filterSetup = true } = {}) {
  const session = inspectSession(item.file, workspace);
  const stat = logStat(item.file);
  const text = readFileSync(item.file, "utf8");
  const events = parseTranscript(text, { inspect: session.inspect, filterSetup });
  const meta = session.metadata();
  if (!meta || meta.id !== item.id || meta.cwd !== item.cwd) throw new Error("WorkBuddy session changed.");
  if (meta.off) return null;
  if (meta.personal !== item.personal) throw new Error("WorkBuddy privacy settings changed.");
  return buildScanFromRaw(events, {
    turnKey: "workbuddy", agentId: "workbuddy", ino: stat.ino,
    fileId: fileIdentity(stat.ino, text), baseTs: stat.birthtimeMs,
  });
}
