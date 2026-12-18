// The server confirms the owner. The live connection and its write permissions
// still use the exact credential. A checkpoint never authorizes another upload.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { connectionKey } from "./state.js";
import { sameIdentity } from "./connection-policy.js";

const digest = value => createHash("sha256").update(value).digest("hex");

export function historyOwner(url, me) {
  if (!url || !sameIdentity({}, me)) throw new Error("Unable to verify the import owner.");
  return digest(JSON.stringify([url, me.space_id ?? null, me.subject.id]));
}

// Older releases saved only a hash of the exact credential. At a verified
// replacement the old key is still in memory. Tag only its own manifests.
export function markOlderImports(previous, me) {
  if (!previous?.subject || !previous.key || !previous.dataDir || !sameIdentity(previous, me) ||
      (previous.spaceId ?? null) !== (me.space_id ?? null)) return;
  const fingerprint = digest(connectionKey(previous));
  const root = path.join(previous.dataDir, "history-imports", fingerprint);
  const tasks = path.join(root, "tasks");
  if (!fs.existsSync(tasks) || fs.existsSync(path.join(root, "worker.lock"))) return;
  if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(tasks).isDirectory()) return;
  for (const entry of fs.readdirSync(tasks, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[A-Za-z0-9_-]{1,80}\.json$/.test(entry.name)) continue;
    const file = path.join(tasks, entry.name);
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { continue; } // Leave an unreadable checkpoint alone; keep checking its neighbours.
    if (!manifest || manifest.owner || manifest.host !== previous.assistant || manifest.fingerprint !== fingerprint ||
        !manifest.batch_id || manifest.request_id + ".json" !== entry.name) continue;
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      manifest.owner = historyOwner(previous.url, me);
      fs.writeFileSync(temporary, JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
}
