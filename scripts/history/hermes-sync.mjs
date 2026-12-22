/** Offline history upload adapter for Hermes (whose live plugin is Python). */
import { createHash } from "node:crypto";
import { STATE_COMMAND_LOCK_TIMEOUT_MS } from "../../claude-code/hooks/scripts/lib/constants.js";
import { seal as sharedSeal } from "../../claude-code/hooks/scripts/lib/session.js";
import { applyConnectionScope, connectionKey, mutateState, readState, sessionIdFor } from "../../claude-code/hooks/scripts/lib/state.js";
import { scanToTaggedMessages as genericScanToTagged } from "../../cursor/hooks/scripts/lib/generic-transcript.js";
import { truncateMiddle } from "../../cursor/hooks/scripts/lib/generic-turn.js";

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

export async function lockPersonal(client, hostSessionId, config, signal, expectedGen) {
  const key = connectionKey(config);
  const state = applyConnectionScope(readState(config.dataDir, hostSessionId), key).state;
  const id = config.engineSessionId ?? state.engineSessionId ?? sessionIdFor(hostSessionId);
  let existing = null;
  try {
    const found = await client.getSession(id, signal);
    if (found?.project_id === undefined) throw new Error("the engine did not confirm this session's destination");
    existing = found;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (existing && existing.project_id !== null) {
    return `EverOS: this session is already bound to project ${existing.project_id} and cannot switch in place.`;
  }
  const saved = mutateState(config.dataDir, hostSessionId, (cur) => {
    if (!cur.upload || (expectedGen !== undefined && (cur.privacyGen ?? 0) !== expectedGen)) return null;
    const scoped = applyConnectionScope(cur, key).state;
    return {
      ...scoped,
      destination: "personal",
      boundProject: undefined,
      project: null,
      engineSessionId: id,
      personalConfirmed: true,
      privacyGen: (cur.privacyGen ?? 0) + 1,
      connKey: key,
    };
  }, { timeoutMs: STATE_COMMAND_LOCK_TIMEOUT_MS });
  if (!saved.ok || !saved.written) return "EverOS: could not bind this session to personal memory.";
  return null;
}

export const seal = sharedSeal;
