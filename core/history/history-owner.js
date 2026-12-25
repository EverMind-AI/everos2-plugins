// The server confirms the owner. The live connection and its write permissions
// still use the exact credential. A checkpoint never authorizes another upload.
import { createHash } from "node:crypto";
import { adoptManifests, importReminders } from "#everos/history-manifest";
import { connectionKey } from "#everos/session-store";
import { memoryPolicy, sameIdentity } from "../connection/connection-policy.js";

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
  adoptManifests(previous, fingerprint, historyOwner(previous.url, me));
}

// Only the engine knows if the uploader is offline or sibling rows still run.
export async function importNotice(config, me, host, project, get, stillHere) {
  if (!sameIdentity(config, me) || !memoryPolicy(me.assistant_scope, me, project).canCapture) return;
  const fingerprint = digest(connectionKey(config));
  const scope = digest(JSON.stringify([historyOwner(config.url, me), host, project]));
  for (const {id, name} of importReminders(config, fingerprint, scope)) {
    if (!stillHere()) return;
    const batch = await get(id);
    if (batch?.id !== id || batch.request_id + ".json" !== name || !stillHere() ||
        !Array.isArray(batch.sessions) || !batch.sessions.length ||
        !batch.sessions.every(row => row.destination === "project" && row.project_id === project)) continue;
    const claim = () => importReminders(config, fingerprint, scope, name);
    if (["saved", "completed"].includes(batch.state) &&
        ["not_applicable", "submitted"].includes(batch.consolidation?.state)) {
      claim();
      continue;
    }
    const {completed, total} = batch.upload ?? {};
    if (batch.resume_available !== true || !Number.isSafeInteger(completed) || completed < 0 ||
        total !== batch.sessions.length || completed > total || !claim()) continue;
    const message = config.lang === "en"
      ? `EverOS: A project import needs attention. Uploaded ${completed}/${total} conversations. Check progress or resume?`
      : `EverOS：上次项目历史同步有未完成的步骤，已上传 ${completed}/${total} 段对话。要查看进度或继续吗？`;
    return { message, context: `In your first reply briefly offer to check progress, resume or skip the previous project history import (uploaded ${completed}/${total}, batch_id=${id}). Use import-history status or resume only on explicit request. Never rescan or re-import. Keep the ID private.` };
  }
}
