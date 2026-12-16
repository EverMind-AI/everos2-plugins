// No connection messages in recall, history, memory or forwarded tools.
// Bare legacy secrets are indistinguishable from hashes outside a join call.
export function includesCredential(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return /\/join\/[a-z2-7]{26}|#pair=[a-z-]+\.[a-f0-9]{64}|evr-inv-[a-z2-7]{16,}|evr-key-[a-z0-9_-]{24,}|evk_[a-z0-9_-]{8,}/i.test(text);
}

export function isSetupMessage(message) {
  if (includesCredential(message)) return true;
  const isJoin = (call) => [call?.name, call?.function?.name, call?.tool].includes("everos_join");
  return [message?.tool_calls, message?.toolCalls, message?.content].some(
    list => Array.isArray(list) && list.some(isJoin),
  );
}
