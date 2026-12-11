import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_NAME,
  DEFAULT_CLIENT_CONFIG,
  RECALL_DEADLINE_MS,
  RECALL_DEADLINE_MIN_MS,
  RECALL_DEADLINE_MAX_MS,
} from "./constants.js";

/** A value that is absent or whitespace-only counts as unset and never shadows a lower layer. */
function nonBlank(v) {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

function expandHome(p, home) {
  return p === "~" || p.startsWith("~/") ? path.join(home, p.slice(1)) : p;
}

/** Scheme added when missing, trailing slashes dropped (the engine may sit under a path); null when unusable. */
export function normalizeUrl(raw) {
  const candidate = nonBlank(raw);
  if (candidate === undefined) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) ? candidate : `http://${candidate}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function isLoopback(url) {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function boundedInt(raw, fallback, min, max) {
  const parsed = Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function truthy(v) {
  return ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase());
}

function readClientConfig(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * One profile of the client configuration: `EVEROS_PROFILE`, else the file's
 * `current`, else "default". The file is `{"current", "profiles": {name: {"url",
 * "key", "subject"}}}`; the earlier flat form `{"url", "key", "subject"}` is the
 * one profile "default". A profile asked for and not there is nothing.
 */
function pickProfile(saved, wanted) {
  const profiles = saved.profiles;
  const name = wanted ?? nonBlank(saved.current) ?? "default";
  if (profiles && typeof profiles === "object" && !Array.isArray(profiles)) {
    const entry = profiles[name];
    return { name, entry: entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {} };
  }
  return { name, entry: name === "default" ? saved : {} };
}

/**
 * Where the engine is and which key to show: `EVEROS_URL` / `EVEROS_KEY`, else
 * the profile of the client configuration that `everos connect` or the desktop
 * app wrote - the same order as the engine's own CLI. The file is read on every
 * hook, so connecting takes effect without restarting the host. Who the plugin
 * acts as comes from the key alone.
 */
export function loadConfig(env = process.env) {
  const home = nonBlank(env.HOME) ?? os.homedir();
  const clientConfig = expandHome(nonBlank(env.EVEROS_AUTH__CLIENT_CONFIG) ?? DEFAULT_CLIENT_CONFIG, home);
  const { name: profile, entry: saved } = pickProfile(readClientConfig(clientConfig), nonBlank(env.EVEROS_PROFILE));
  const envKey = nonBlank(env.EVEROS_KEY);
  const key = envKey ?? nonBlank(saved.key) ?? null;
  return {
    url: normalizeUrl(nonBlank(env.EVEROS_URL) ?? nonBlank(saved.url)),
    key,
    // The subject the saved key belongs to, used only to label the user's
    // messages; it says nothing about a key given in the environment.
    subject: envKey ? null : nonBlank(saved.subject) ?? null,
    clientConfig,
    profile,
    dataDir: nonBlank(env.CLAUDE_PLUGIN_DATA) ?? nonBlank(env.PLUGIN_DATA) ?? path.join(home, ".everos2", "plugins", AGENT_NAME),
    recallTimeoutMs: boundedInt(
      env.EVEROS_PLUGIN_RECALL_TIMEOUT_MS,
      RECALL_DEADLINE_MS,
      RECALL_DEADLINE_MIN_MS,
      RECALL_DEADLINE_MAX_MS,
    ),
    verbose: truthy(env.EVEROS_PLUGIN_VERBOSE),
    debug: truthy(env.EVEROS_PLUGIN_DEBUG),
  };
}

export function isConnected(config) {
  return Boolean(config.url && config.key);
}
