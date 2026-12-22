// The server confirms the owner. The live connection and its write permissions
// still use the exact credential. A checkpoint never authorizes another upload.
import { createHash } from "node:crypto";
import { adoptManifests } from "#everos/history-manifest";
import { connectionKey } from "#everos/session-store";
import { sameIdentity } from "../connection/connection-policy.js";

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
