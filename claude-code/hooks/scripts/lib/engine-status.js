/**
 * Engine capability probe (`GET /api/v3/status`): inspects active strategies,
 * missing models (`strategies_not_ready`) and track modes (`tracks`), cached
 * per engine connection `(url, profile, subject)` in the session state.
 */

import { connectionKey } from "./state.js";

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Cache key invalidated whenever the engine URL, profile, subject, or key changes (never stores raw key). */
export function statusCacheKey(config, subject = config?.subject ?? null) {
  return connectionKey(config, subject);
}

/** Normalize raw `GET /api/v3/status` data into a compact persisted snapshot. */
export function parseEngineStatus(raw, key) {
  if (!isPlainObject(raw)) return { key, ok: false, checkedAt: new Date().toISOString() };
  const hasKnownShape = Array.isArray(raw.strategies) || isPlainObject(raw.tracks) || typeof raw.recall === "string";
  if (!hasKnownShape) return { key, ok: false, checkedAt: new Date().toISOString() };
  const strategies = Array.isArray(raw.strategies) ? raw.strategies.map(String) : [];
  const notReady = {};
  if (isPlainObject(raw.strategies_not_ready)) {
    for (const [name, missing] of Object.entries(raw.strategies_not_ready)) {
      if (Array.isArray(missing)) notReady[name] = missing.map(String);
    }
  }
  const tracks = {};
  if (isPlainObject(raw.tracks)) {
    for (const [k, v] of Object.entries(raw.tracks)) {
      if (typeof v === "string") tracks[k] = v;
    }
  }
  return {
    key,
    ok: true,
    checkedAt: new Date().toISOString(),
    strategies,
    strategiesNotReady: notReady,
    tracks,
    recall: typeof raw.recall === "string" ? raw.recall : null,
    degraded: Array.isArray(raw.degraded) ? raw.degraded.map(String) : [],
  };
}

/** Probe `GET /api/v3/status` safely: never throws, returns `{key, ok: false}` on error or legacy response. */
export async function probeEngineStatus(client, config, signal, debug, subject = config?.subject ?? null) {
  const key = statusCacheKey(config, subject);
  try {
    const raw = await client.status(signal);
    return parseEngineStatus(raw, key);
  } catch (error) {
    debug?.(`GET /status failed: ${error.message}`);
    return { key, ok: false, checkedAt: new Date().toISOString() };
  }
}

/** Return the cached engine status only when it matches the active connection key. */
export function validCachedStatus(state, config, subject = config?.subject ?? null) {
  const cached = state?.engineStatus;
  if (!isPlainObject(cached)) return null;
  return cached.key === statusCacheKey(config, subject) ? cached : null;
}

/**
 * Whether the engine is confirmed to answer the `work` track via single-round
 * `agent_memory.recall` (XML routes). Unknown or legacy status returns `null`.
 */
export function agentSingleRecallState(status) {
  if (!status || !status.ok) return null;
  const agentTrack = status.tracks?.work ?? null;
  if (agentTrack === "off") return "off";
  if (agentTrack === "multi") return "multi";
  if (status.strategies?.includes("agent_memory.recall")) return "single";
  return "unavailable";
}

function strategyState(status, name) {
  if (status.strategies?.includes(name)) return "ready";
  const missing = status.strategiesNotReady?.[name];
  if (Array.isArray(missing) && missing.length > 0) return `missing ${missing.join(", ")}`;
  return "off";
}

/**
 * One-line summary of plugin config, actual session write mode (when known),
 * and engine AgentMemory capabilities. Keeps project binding, plugin recall
 * scope and MCP tool availability distinct.
 */
export function capabilityLine(state, config) {
  const memory = config?.memory ?? "all";
  const lang = config?.lang ?? "auto";
  const parts = [`memory=${memory}`, `lang=${lang}`];
  if (state?.writeMode) parts.push(`session write_mode=${state.writeMode}`);
  const status = validCachedStatus(state, config);

  if (!status) {
    return `EverOS config: ${parts.join(", ")}.`;
  }
  if (!status.ok) {
    return `EverOS config: ${parts.join(", ")}; engine capabilities unknown.`;
  }

  const agentTrack = status.tracks?.work ?? "unknown";
  const extract = strategyState(status, "agent_memory.extract");
  const recall = strategyState(status, "agent_memory.recall");
  const engineBits = [`work track=${agentTrack}`, `extract=${extract}`, `recall=${recall}`];
  let line = `EverOS config: ${parts.join(", ")}; engine: ${engineBits.join(", ")}.`;

  if (memory === "agent_memory") {
    if (agentTrack === "off") {
      line += " Warning: engine work track is off (only generic fallback search may answer).";
    } else if (agentTrack === "multi") {
      line += " Note: engine work track is multi (multi-round recall, not single-round XML routes).";
    } else if (recall !== "ready") {
      line += ` Warning: agent_memory.recall is not ready (${recall}).`;
    }
  }
  return line;
}
