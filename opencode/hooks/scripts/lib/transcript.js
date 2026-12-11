import { parseTimestampMs, toEverosTurnMessages } from "./generic-turn.js";

const turnBuffers = new Map();
const sessionHistory = new Map();

function upsertMessage(map, sessionId, msg, maxLen) {
  const list = map.get(sessionId) ?? [];
  const stamped = { ...msg, ts: parseTimestampMs(msg.ts) ?? Date.now() };
  if (stamped.id) {
    const idx = list.findIndex((item) => item.id === stamped.id);
    if (idx !== -1) {
      list[idx] = { ...stamped, ts: list[idx].ts ?? stamped.ts };
      map.set(sessionId, list);
      return;
    }
  }
  list.push(stamped);
  if (list.length > maxLen) list.splice(0, list.length - maxLen);
  map.set(sessionId, list);
}

export function recordSessionMessage(sessionId, msg) {
  if (!sessionId || !msg) return;
  upsertMessage(turnBuffers, sessionId, msg, 400);
  upsertMessage(sessionHistory, sessionId, msg, 1000);
}

export function recordHistoryMessages(sessionId, msgs) {
  if (!sessionId || !Array.isArray(msgs)) return;
  for (const msg of msgs) {
    if (msg) upsertMessage(sessionHistory, sessionId, msg, 1000);
  }
}

export function drainTurnMessages(sessionId, { userId = "user", agentId = "opencode", turnKey = "turn" } = {}) {
  const list = turnBuffers.get(sessionId) ?? [];
  if (!list.length) return [];
  turnBuffers.set(sessionId, []);
  return toEverosTurnMessages(list, { userId, agentId, turnKey });
}

export function clearTurnBuffer(sessionId) {
  turnBuffers.delete(sessionId);
}

export function clearSessionBuffer(sessionId) {
  turnBuffers.delete(sessionId);
  sessionHistory.delete(sessionId);
}

export async function readAllMessages(sessionKey, { userId = "user", agentId = "opencode" } = {}) {
  const list = sessionHistory.get(sessionKey) ?? [];
  return toEverosTurnMessages(list, { userId, agentId, turnKey: "opencode-sync" });
}
