import { parseTimestampMs, toEverosTurnMessages } from "./generic-turn.js";

const turnBuffers = new Map();
const sessionHistory = new Map();

export function pushSessionEventMessage(sessionId, msg) {
  if (!sessionId || !msg) return;
  const stamped = { ...msg, ts: parseTimestampMs(msg.ts) ?? Date.now() };
  const turn = turnBuffers.get(sessionId) ?? [];
  turn.push(stamped);
  if (turn.length > 500) turn.splice(0, turn.length - 500);
  turnBuffers.set(sessionId, turn);

  const hist = sessionHistory.get(sessionId) ?? [];
  hist.push(stamped);
  if (hist.length > 1000) hist.splice(0, hist.length - 1000);
  sessionHistory.set(sessionId, hist);
}

export function drainSessionTurn(sessionId, { userId = "user", agentId = "dsh", turnKey = "turn" } = {}) {
  const list = turnBuffers.get(sessionId) ?? [];
  if (!list.length) return [];
  turnBuffers.set(sessionId, []);
  return toEverosTurnMessages(list, { userId, agentId, turnKey });
}

export function clearTurnBuffer(sessionId) {
  turnBuffers.delete(sessionId);
}

export function clearSessionEvents(sessionId) {
  turnBuffers.delete(sessionId);
  sessionHistory.delete(sessionId);
}

export async function readAllMessages(sessionKey, { userId = "user", agentId = "dsh" } = {}) {
  const list = sessionHistory.get(sessionKey) ?? [];
  return toEverosTurnMessages(list, { userId, agentId, turnKey: "dsh-sync" });
}
