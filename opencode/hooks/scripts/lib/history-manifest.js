import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Only touch an unowned, idle manifest under the original key's directory.
export function adoptManifests(previous, fingerprint, owner) {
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
      manifest.owner = owner;
      fs.writeFileSync(temporary, JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
}
