/** Explicit personal imports stay local until the person confirms the folders. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { discover, within } from "#everos/history-catalog";
import { adapters } from "#everos/history-inputs";
import { directoryForImport, manifestPath } from "#everos/history-store";
import { isSetupMessage, includesCredential } from "#everos/credentials";
import { readControl } from "#everos/history-fields";
import { askPerson } from "#everos/history-choice";
import { sessionIdFor } from "#everos/session-store";
import { MAX_SESSIONS, frozenMessages, snapshotMessages, hash, saveTask, registerTask, checkSnapshot } from "./tasks.mjs";
import { localState, readSnapshot, verifyDestination } from "./transfer.mjs";
import { useChinese } from "../../connection/connection-summary.js";
import { historyOwner } from "../history-owner.js";
import { classify, linkSnapshot } from "../../project/local-links.js";
import { privacySignal } from "./prescreen.mjs";

export function personalDirectory(config, me, scope) {
  const { rows } = linkSnapshot({ server:config.url, linkDir:config.linkDir }, me);
  const checked = new Map();
  return cwd => {
    if (!checked.has(cwd)) {
      const eligible = (!scope.workspace || within(scope.workspace, cwd)) &&
        !scope.exclude.some(dir => within(dir, cwd)) &&
        classify(cwd, me.projects, rows).status === "unlinked";
      checked.set(cwd, eligible);
    }
    return checked.get(cwd);
  };
}

export function validPersonalEntry(item, host) {
  return item?.host === host && item.destination === "personal" && item.project_id === null;
}

function folder(value) {
  if (typeof value !== "string" || (!path.isAbsolute(value) && value !== ".")) {
    throw new Error("Specify the exact folder to include or exclude.");
  }
  return directoryForImport(value);
}

function confirmation(config, days, folders, incomplete) {
  const zh = useChinese(config);
  const paths = [...folders].sort().join("\n");
  const note = incomplete ? (zh ? "部分记录无法核实，已跳过。\n" : "Some history could not be checked and was skipped.\n") : "";
  return {
    label: zh ? "导入历史对话" : "Import past conversations",
    question: note + (zh
      ? `将以下目录中最近 ${days} 天有更新的完整对话导入个人记忆？仅你可见。\n${paths}\n\n如需调整，请取消并告诉助手时间范围或目录。`
      : `Import full chats updated in the last ${days === 1 ? "24 hours" : days + " days"} from these folders into your private memory? Only you can see them.\n${paths}\n\nTo change the range or folders, cancel and tell your assistant.`),
    choices: zh ? ["导入", "取消"] : ["Import", "Cancel"],
  };
}

// This command is never part of pairing. The authenticated space is checked
// before discovery. A preview never returns chat text or paths to the model.
export async function personalImport(ctx, { space, days = 7, workspace, exclude = [], ask }) {
  const { host, config, sourceRoots, currentSession } = ctx;
  if (!Number.isInteger(days) || days < 1 || days > 7) throw new Error("Choose a whole number from 1 to 7 days.");
  if (!config.subject || config.envKey || !config.isCurrent() || !ask) {
    throw new Error("Verify the current account before importing.");
  }
  const me = await verifyDestination(config, {anchors:true});
  if (!space || me.space_id !== space || !config.isCurrent()) throw new Error("Cannot verify the requested Memory Space.");
  const owner = historyOwner(config.url, me);
  const personal = { workspace:workspace === undefined ? null : folder(workspace), exclude:exclude.map(folder) };
  const eligible = personalDirectory(config, me, personal);
  const scanned = Date.now();
  const since = scanned - days * 86400000;
  const {items, warnings} = await discover(personal.workspace ?? path.parse(process.cwd()).root,
    [host], {sourceRoots, updatedSince:since});
  const entries = [];
  const sessions = new Set();
  const folders = new Set();
  let incomplete = warnings.length > 0;
  for (const item of items) {
    if (!config.isCurrent()) throw new Error("The connection changed. Start again.");
    if (item.host !== host || item.id === currentSession || !Number.isFinite(item.mtime) ||
        item.mtime < since || item.mtime > scanned - 10000) continue;
    try {
      const local = localState(item,config,{sourceRoots});
      if (local.blocked || local.state.wrote || local.state.hasEngineTurns || !eligible(item.cwd)) continue;
      const session_id = local.state.engineSessionId ?? sessionIdFor(item.id);
      if (sessions.has(session_id)) continue;
      const visited = new Set([item.cwd]);
      const scan = await readSnapshot(item,item.cwd,adapters[host].transcript,dir => {
        visited.add(dir);
        return eligible(dir);
      });
      if (!scan || includesCredential(scan) ||
          [...visited].some(dir => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(dir) || includesCredential(dir))) continue;
      const messages = snapshotMessages(item,scan,local.state,config,0,session_id,readControl(local).aliases);
      if (!messages.length || messages.some(m => isSetupMessage(m) ||
          privacySignal(JSON.stringify(m),true,item.cwd) === "privacy_hold")) continue;
      const {snippet, title, ...locator} = item;
      entries.push({...locator, source_key:hash(item.key), session_id, destination:"personal",
        project_id:null, engineLastSeq:0, ...frozenMessages(local, messages)});
      sessions.add(session_id);
      for (const dir of visited) folders.add(dir);
    } catch { incomplete = true; }
  }
  if (!config.isCurrent()) throw new Error("The connection changed. Start again.");
  if (!entries.length) {
    if (incomplete) throw new Error("Some history could not be checked. Nothing was imported.");
    return {state:"empty", message:"No eligible conversations. Nothing was imported."};
  }
  if (entries.length > MAX_SESSIONS) throw new Error("Too many conversations for one batch. Choose a shorter range or a folder.");
  if (!await askPerson(ask, confirmation(config, days, folders, incomplete))) {
    return {state:"cancelled", message:"No conversations were imported."};
  }
  if (!config.isCurrent()) throw new Error("The connection changed. Start again.");
  const current = await verifyDestination(config, {anchors:true});
  const recheck = personalDirectory(config, current, personal);
  if (historyOwner(config.url, current) !== owner || ![...folders].every(recheck)) {
    throw new Error("The account or project folders changed. Start again.");
  }
  for (const item of entries) checkSnapshot(ctx, item);
  if (!config.isCurrent()) throw new Error("The connection changed. Start again.");
  const id = randomUUID();
  const task = saveTask(ctx, {id, host, fingerprint:ctx.fingerprint, owner, personal,
    workspace_name:"Personal history", days, scanned_at:new Date(scanned).toISOString(), entries});
  return registerTask(ctx, manifestPath(ctx,"tasks",id), task);
}
