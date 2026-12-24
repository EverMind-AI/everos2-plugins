// A key can rotate without moving the conversation. Stored v1 keys consist of
// [url, profile, subject, key fingerprint]. New keys also record the space.
function parts(key) {
  try {
    const value = JSON.parse(key);
    return Array.isArray(value) && value.length >= 4 ? value : [];
  } catch { return []; }
}

export function sessionBinding(state, next) {
  if (!next || !state.connKey || state.connKey === next) return "unchanged";
  const [url, , subject, fingerprint, space] = parts(state.connKey);
  const [to, , person, credential, scope] = parts(next);
  if (url && to === url && (!subject || !person || subject === person) &&
      (!space || !scope || space === scope) && fingerprint && fingerprint === credential) return "rotate";
  if (url && to === url && subject && subject === person && scope === space) return "rotate";
  // An unbound onboarding turn has no destination. An existing personal
  // destination (null), a refused project and an explicit binding all count.
  return hasDestination(state) ? "pause" : "unbound";
}

// Local status must finish before pending claims, network calls or rebinding.
// Explicit `everos_status` MCP calls pass `allowOff: true` so recording off
// never blocks remote status checks (only corrupt state and target switches do).
export function localStatusReason(detail, connection, { allowOff = false } = {}) {
  if (!detail.ok) return "unreadable";
  const state = detail.state;
  if (state.targetPaused || sessionBinding(state, connection) === "pause") return "target_paused";
  return (state.upload || allowOff) ? null : "local";
}

function hasDestination(state) {
  return state.initialProject !== undefined || state.project !== undefined ||
    state.boundProject || state.destination === "personal" || state.wrote ||
    state.engineSessionId || state.hasEngineTurns || state.autoConfirmed || state.autoPaused ||
    state.personalCheck || state.recordingAnchors;
}

export const switchHint = "This conversation belongs to your previous EverOS identity or destination. Automatic saving and recall are paused. Start a new conversation here or switch back. Paused turns will not be uploaded.";

// A local precheck gates host work. It cannot grant permission to send data.
export const recordingEnabled = state => state?.upload === true;
export const captureEnabled = detail => detail?.ok === true && recordingEnabled(detail.state);
export const requiresTranscriptFloor = (command, before) =>
  command === "sync" || (command === "on" && !captureEnabled(before));

// Pruning may not erase a privacy boundary or undo a previously fixed target.
export function preserveSession(state) {
  const keepTarget = s => hasDestination(s) || s.targetPaused || s.protectHistory;
  return !recordingEnabled(state) || state.hadOffGap || (state.privacyGen ?? 0) > 0 ||
    Boolean(state.privacyFloor) || keepTarget(state) ||
    Object.values(state.savedConnections ?? {}).some(keepTarget);
}
