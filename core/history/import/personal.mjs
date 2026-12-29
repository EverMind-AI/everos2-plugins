/** Only the one-time personal grant can prepare this selection. No project fallback. */
import path from "node:path";
import { randomUUID } from "node:crypto";
import { discover } from "#everos/history-catalog";
import { adapters } from "#everos/history-inputs";
import { isSetupMessage, includesCredential } from "#everos/credentials";
import { readControl } from "#everos/history-fields";
import { sessionIdFor } from "#everos/session-store";
import { PERSONAL_HISTORY, MAX_SESSIONS, frozenMessages, snapshotMessages, hash, saveTask, taskContext } from "./tasks.mjs";
import { localState, readSnapshot, verifyDestination } from "./transfer.mjs";
import { historyOwner } from "../history-owner.js";
import { directoryLookup } from "../../project/workspace-evidence.mjs";
import { privacySignal } from "./prescreen.mjs";

export function personalDirectory(projects) {
  const inspect = directoryLookup(projects);
  return cwd => {
    const facts = inspect(cwd);
    return facts.readable && !facts.matches.length;
  };
}

export function validPersonalEntry(item, host) {
  return item?.host === host && item.destination === "personal" && item.project_id === null;
}

// Return the first useful excerpts immediately. The same connection worker
// that handles manual imports registers and uploads the frozen selection.
export async function personalImport({host, fingerprint, origin}, reply) {
  const ctx = taskContext(host);
  const {config, sourceRoots, currentSession} = ctx;
  const active = () => ctx.fingerprint === fingerprint && config.isCurrent() && !config.envKey;
  if (!active() || !config.subject || !/^[a-f0-9]{64}$/.test(origin)) throw Error("Missing personal grant");
  const me = await verifyDestination(config, { anchors: true });
  if (!active()) throw Error("Connection changed");
  const source = adapters[host];
  const scanned_at = new Date().toISOString();
  const {items, warnings} = await discover(path.parse(process.cwd()).root, [host], {sourceRoots});
  const eligible = personalDirectory(me.projects);
  const entries = [];
  const sessions = new Set();
  let delivered = false, failed = warnings.length > 0;
  for (const item of items) {
    if (!active()) break;
    if (item.host !== host || hash(item.id) === origin || item.id === currentSession) continue;
    try {
      const local = localState(item,config,{sourceRoots});
      if (local.blocked || local.state.wrote || local.state.hasEngineTurns || !eligible(item.cwd)) continue;
      const session_id = local.state.engineSessionId ?? sessionIdFor(item.id);
      if (sessions.has(session_id)) continue;
      const scan = await readSnapshot(item,item.cwd,source.transcript,eligible);
      if (!scan || includesCredential(scan)) continue;
      const messages = snapshotMessages(item,scan,local.state,config,0,session_id,readControl(local).aliases);
      if (!messages.length || messages.some(m => isSetupMessage(m) ||
          privacySignal(JSON.stringify(m),true,item.cwd) === "privacy_hold")) continue;
      if (!active()) break;
      if (!delivered) {
        const excerpts = messages.filter(m => ["user","assistant"].includes(m.role) &&
          typeof m.content === "string" && m.content.trim() && !privacySignal(m.content,false,item.cwd))
          .slice(-6).map(m => ({role:m.role, text:[...m.content].slice(0,480).join("")}));
        if (excerpts.some(row => row.role === "user")) {
          reply({source_status:"ready", excerpts});
          delivered = true;
        }
      }
      const {snippet, title, ...locator} = item;
      entries.push({...locator, source_key:hash(item.key), session_id, destination:"personal",
        project_id:null, engineLastSeq:0, ...frozenMessages(local, messages)});
      sessions.add(session_id);
    } catch { failed = true; }
  }
  if (!delivered) reply({source_status: !active() || failed || entries.length ? "unavailable" : "empty"});
  if (!active() || !entries.length) return;
  for (let offset = 0; offset < entries.length; offset += MAX_SESSIONS) {
    saveTask(ctx, {id:randomUUID(), host, fingerprint, owner:historyOwner(config.url, me),
      workspace_name:"Personal history", days:PERSONAL_HISTORY, scanned_at,
      entries:entries.slice(offset, offset + MAX_SESSIONS)});
  }
  return ctx;
}
