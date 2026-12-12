import crypto from "node:crypto";
import { parseTimestampMs, toEverosTurnMessages } from "./generic-turn.js";

const historyBySession = new Map();
const lastTurnSigBySession = new Map();
const turnSeqBySession = new Map();

function canonicalize(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
  return out;
}

function turnSignature(messages) {
  const payload = JSON.stringify(messages.map(canonicalize));
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

function hasStableIdentity(messages) {
  return messages.some(
    (m) => (m?.id !== undefined && m?.id !== null && m?.id !== "")
      || parseTimestampMs(m?.ts ?? m?.timestamp) != null,
  );
}

/**
 * Record a completed Pi turn and return `{ stamped, turnKey, duplicate }`.
 * - Deduplicates consecutive identical `agent_end` retries ONLY when messages
 *   carry explicit IDs/timestamps, using a full canonical SHA-256 over roles,
 *   full content, tool calls/args, IDs, and timestamps so distinct turns with
 *   matching short text (e.g. "continue" -> "Done.") are never dropped.
 * - Each turn receives a deterministic `turnKey` shared identically between
 *   `agent_end` and `readAllMessages` (`/everos sync`).
 */
export function rememberTurn(sessionId, messages) {
  if (!sessionId || !Array.isArray(messages) || !messages.length) {
    return { stamped: [], turnKey: `${sessionId}:empty`, duplicate: true };
  }
  const sig = turnSignature(messages);
  if (hasStableIdentity(messages)) {
    if (lastTurnSigBySession.get(sessionId) === sig) {
      return { stamped: [], turnKey: `${sessionId}:${sig}`, duplicate: true };
    }
    lastTurnSigBySession.set(sessionId, sig);
  }
  const seq = (turnSeqBySession.get(sessionId) ?? 0) + 1;
  turnSeqBySession.set(sessionId, seq);
  const base = Date.now();
  const stamped = messages.map((m, idx) => ({
    ...m,
    ts: parseTimestampMs(m?.ts ?? m?.timestamp) ?? base + idx,
  }));
  const anchorTs = stamped[0]?.ts ?? base;
  const turnKey = hasStableIdentity(messages)
    ? `${sessionId}:${anchorTs}:${sig}`
    : `${sessionId}:${anchorTs}:${seq}:${sig}`;
  const turns = historyBySession.get(sessionId) ?? [];
  turns.push({ turnKey, stamped });
  if (turns.length > 200) turns.splice(0, turns.length - 200);
  historyBySession.set(sessionId, turns);
  return { stamped, turnKey, duplicate: false };
}

export function clearSessionHistory(sessionId) {
  historyBySession.delete(sessionId);
  lastTurnSigBySession.delete(sessionId);
  turnSeqBySession.delete(sessionId);
}

export async function readAllMessages(sessionKey, { userId = "user", agentId = "pi" } = {}) {
  const turns = historyBySession.get(sessionKey) ?? [];
  const all = [];
  for (const { turnKey, stamped } of turns) {
    all.push(...toEverosTurnMessages(stamped, { userId, agentId, turnKey }));
  }
  return all;
}
