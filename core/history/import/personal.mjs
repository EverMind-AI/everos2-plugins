/** One explicit self-connection grant, never a project invitation or a UI flag. */
import path from "node:path";
import { discover } from "#everos/history-catalog";
import { adapters } from "#everos/history-inputs";
import { isSetupMessage, includesCredential } from "#everos/credentials";
import { readControl } from "#everos/history-fields";
import { snapshotMessages, hash, taskContext } from "./tasks.mjs";
import { localState, readSnapshot, transfer, verifyDestination } from "./transfer.mjs";
import { directoryLookup } from "../../project/workspace-evidence.mjs";
import { privacySignal } from "./prescreen.mjs";

// Only excerpts from a few recent turns are passed to the requesting host.
// Authoritative background processing runs over complete eligible sessions.
export async function personalImport({host, fingerprint, origin}, reply) {
  const ctx = taskContext(host);
  const {config, sourceRoots, currentSession} = ctx;
  const active = () => ctx.fingerprint === fingerprint && config.isCurrent() && !config.envKey;
  if (!active() || !config.subject || !/^[a-f0-9]{64}$/.test(origin)) throw Error("Missing personal grant");
  const me = await verifyDestination(config);
  if (!active()) throw Error("Connection changed");
  const source = adapters[host];
  const {items, warnings} = await discover(path.parse(process.cwd()).root, [host], {sourceRoots});
  const inspect = directoryLookup(me.projects);
  const eligible = cwd => {
    const facts = inspect(cwd);
    return facts.readable && !facts.matches.length;
  };
  let delivered = false, failed = warnings.length > 0, sent = 0;
  for (const item of items) {
    if (!active()) break;
    if (item.host !== host || hash(item.id) === origin || item.id === currentSession) continue;
    try {
      const local = localState(item,config,{sourceRoots});
      if (local.blocked || local.state.wrote || local.state.hasEngineTurns || !eligible(item.cwd)) continue;
      const scan = await readSnapshot(item,item.cwd,source.transcript,eligible);
      if (!scan || includesCredential(scan)) continue;
      const messages = snapshotMessages(item,scan,local.state,config,0,null,readControl(local).aliases);
      if (!messages.length || messages.some(m => isSetupMessage(m) ||
          privacySignal(JSON.stringify(m),true,item.cwd) === "privacy_hold")) continue;
      const excerpts = messages.filter(m => ["user","assistant"].includes(m.role) &&
        typeof m.content === "string" && m.content.trim() && !privacySignal(m.content,false,item.cwd))
        .slice(-6).map(m => ({role:m.role, text:[...m.content].slice(0,480).join("")}));
      if (!active()) break;
      if (!delivered && excerpts.some(row => row.role === "user")) {
        reply({source_status:"ready", excerpts});
        delivered = true;
      }
      const done = await transfer(item,item.cwd,config,{sourceRoots,active});
      if (done.sent) sent++;
    } catch { failed = true; }
  }
  if (!delivered) reply({source_status: !active() || failed || sent ? "unavailable" : "empty"});
  return {sent,failed};
}
