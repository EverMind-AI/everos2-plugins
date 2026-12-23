/** Offline transcript conversion for Hermes (whose live plugin is Python). */
import { createHash } from "node:crypto";
import { sessionIdFor } from "#everos/session-store";
import { scanToTaggedMessages as genericScanToTagged } from "../generic/generic-transcript.js";
import { truncateMiddle } from "../generic/generic-turn.js";

const AGENT_NAME = "hermes";
const HERMES_MAX_CONTENT_CHARS = 250_000;

function hermesStableId(prefix, seed) {
  const digest = createHash("sha256").update(`${prefix}:${seed}`, "utf8").digest("hex").slice(0, 32);
  return `${prefix}_${digest}`;
}

function hermesContentFingerprint(role, content, calls) {
  const h = createHash("sha256");
  h.update(role, "utf8");
  h.update("\x00", "utf8");
  h.update(content, "utf8");
  if (Array.isArray(calls)) {
    for (const c of calls) {
      h.update("\x01", "utf8");
      h.update(String(c?.id ?? ""), "utf8");
      h.update(":", "utf8");
      h.update(String(c?.function?.name ?? ""), "utf8");
    }
  }
  return h.digest("hex").slice(0, 24);
}

/**
 * Recompute Hermes message IDs using the exact formula in
 * `clients/plugins/hermes/__init__.py:_map_turn_messages` so offline imports
 * deduplicate cleanly against live uploads and never resurrect purged messages.
 */
export const hermesTranscript = {
  scanToTaggedMessages(scan, opts = {}) {
    const tagged = genericScanToTagged(scan, { agentId: AGENT_NAME, ...opts });
    const hostIds = scan?.hermesHostIds;
    if (!hostIds || typeof hostIds !== "object") return tagged;
    const engineSessionId = opts.engineSessionId || sessionIdFor(scan.hostSessionId ?? "");
    const aliases = opts.hermesAliases && typeof opts.hermesAliases === "object" ? opts.hermesAliases : null;
    const applyAlias = mid => (aliases && typeof aliases[mid] === "string" && aliases[mid] ? aliases[mid] : mid);
    return tagged.map((entry) => {
      const msg = entry.message;
      const hostId = hostIds[msg.message_id];
      if (!hostId) return entry;
      const identity = `${engineSessionId}:host:${hostId}`;
      if (msg.role === "user") {
        const content = truncateMiddle(msg.content, HERMES_MAX_CONTENT_CHARS);
        const fp = hermesContentFingerprint("user", content);
        return { ...entry, message: { ...msg, content, message_id: applyAlias(hermesStableId("u", `${identity}:${fp}`)) } };
      }
      if (msg.role === "assistant") {
        const content = truncateMiddle(msg.content, HERMES_MAX_CONTENT_CHARS);
        const fp = hermesContentFingerprint("assistant", content, msg.tool_calls);
        return { ...entry, message: { ...msg, content, message_id: applyAlias(hermesStableId("a", `${identity}:${fp}`)) } };
      }
      if (msg.role === "tool") {
        const callIdStr = String(msg.tool_call_id ?? "").slice(0, 256);
        return { ...entry, message: { ...msg, message_id: applyAlias(hermesStableId("t", `${identity}:${callIdStr}`)) } };
      }
      return entry;
    });
  },
};
