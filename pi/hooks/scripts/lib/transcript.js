import { parseTimestampMs, toEverosTurnMessages } from "./generic-turn.js";

const historyBySession = new Map();

export function rememberTurn(sessionId, messages) {
  if (!sessionId || !Array.isArray(messages) || !messages.length) return [];
  const base = Date.now();
  const stamped = messages.map((m, idx) => ({
    ...m,
    ts: parseTimestampMs(m?.ts ?? m?.timestamp) ?? base + idx,
  }));
  const list = historyBySession.get(sessionId) ?? [];
  list.push(...stamped);
  if (list.length > 500) list.splice(0, list.length - 500);
  historyBySession.set(sessionId, list);
  return stamped;
}

export function clearSessionHistory(sessionId) {
  historyBySession.delete(sessionId);
}

export async function readAllMessages(sessionKey, { userId = "user", agentId = "pi" } = {}) {
  const list = historyBySession.get(sessionKey) ?? [];
  return toEverosTurnMessages(list, { userId, agentId, turnKey: "pi-sync" });
}
