import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_NAME,
  CONSOLIDATE_CHECK_INTERVAL_MS,
  CONSOLIDATE_IDLE_LEAF_COUNT,
  CONSOLIDATE_IDLE_MS,
  CONSOLIDATE_LEAF_COUNT,
  DEFAULT_CLIENT_CONFIG,
  DEFAULT_LANG,
  DEFAULT_MEMORY_MODE,
  DEFAULT_PLUGIN_CONFIG,
  LANG_MODES,
  MEMORY_MODES,
  RECALL_DEADLINE_MAX_MS,
  RECALL_DEADLINE_MIN_MS,
  RECALL_DEADLINE_MS,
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

function boolSetting(envVal, prefVal, fallback) {
  const fromEnv = nonBlank(envVal);
  if (fromEnv !== undefined) {
    const low = fromEnv.toLowerCase();
    if (["1", "true", "yes", "on"].includes(low)) return true;
    if (["0", "false", "no", "off"].includes(low)) return false;
  }
  if (typeof prefVal === "boolean") return prefVal;
  if (typeof prefVal === "string" && prefVal.trim() !== "") {
    const low = prefVal.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(low)) return true;
    if (["0", "false", "no", "off"].includes(low)) return false;
  }
  return fallback;
}

export function readJsonObject(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function pickChoice(raw, allowed, fallback) {
  const text = nonBlank(raw)?.toLowerCase();
  return text && allowed.includes(text) ? text : fallback;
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

// An existing shared installation stays shared until a person explicitly opts
// in. Never shadow an explicit profile, key or location with an assistant file.
function resolveClientFile(env, home, independent, assistant) {
  const pinned = nonBlank(env.EVEROS_AUTH__CLIENT_CONFIG);
  const legacy = expandHome(pinned ?? DEFAULT_CLIENT_CONFIG, home);
  if (pinned || nonBlank(env.EVEROS_PROFILE) || nonBlank(env.EVEROS_KEY) || nonBlank(env.EVEROS_URL)) {
    if (independent) throw new Error("Unset the explicit EverOS profile, config, URL and key before connecting independently.");
    return legacy;
  }
  const local = path.join(path.dirname(legacy), "assistants", assistant, "client.json");
  if (independent || fs.existsSync(local)) return local;
  const shared = readJsonObject(legacy);
  return shared.key || shared.url || Object.keys(shared.profiles ?? {}).length ? legacy : local;
}

/**
 * Where the engine is, which key to show, and user plugin preferences:
 *
 * - Connection: explicit overrides, else assistant config or existing shared `~/.config/everos2/client.json`
 *   (or `EVEROS_AUTH__CLIENT_CONFIG`). Read on every hook so connecting takes
 *   effect without restarting the host.
 * - Plugin preferences: `EVEROS_PLUGIN_MEMORY` / `EVEROS_PLUGIN_LANG`, else
 *   `~/.config/everos2/plugin.json` (or `EVEROS_PLUGIN_CONFIG`), else defaults
 *   (`memory: "all"`, `lang: "auto"`). Kept separate from `client.json` so keys
 *   and user preferences never share one file.
 */
export function loadConfig(env = process.env, { independent = false, assistant = AGENT_NAME } = {}) {
  const home = nonBlank(env.HOME) ?? os.homedir();
  const clientConfig = resolveClientFile(env, home, independent, assistant);
  const pluginConfig = expandHome(nonBlank(env.EVEROS_PLUGIN_CONFIG) ?? DEFAULT_PLUGIN_CONFIG, home);
  const { name: profile, entry: saved } = pickProfile(readJsonObject(clientConfig), nonBlank(env.EVEROS_PROFILE));
  const prefs = readJsonObject(pluginConfig);
  const envKey = nonBlank(env.EVEROS_KEY);
  const key = envKey ?? nonBlank(saved.key) ?? null;

  const memory = pickChoice(
    nonBlank(env.EVEROS_PLUGIN_MEMORY) ?? nonBlank(prefs.memory),
    MEMORY_MODES,
    DEFAULT_MEMORY_MODE,
  );
  const lang = pickChoice(
    nonBlank(env.EVEROS_PLUGIN_LANG) ?? nonBlank(prefs.lang),
    LANG_MODES,
    DEFAULT_LANG,
  );
  const rawTimeout = nonBlank(env.EVEROS_PLUGIN_RECALL_TIMEOUT_MS);
  const consolidateAuto = boolSetting(env.EVEROS_PLUGIN_CONSOLIDATE_AUTO, prefs.consolidate_auto, true);
  const consolidateCount = boundedInt(
    nonBlank(env.EVEROS_PLUGIN_CONSOLIDATE_COUNT) ?? prefs.consolidate_count,
    CONSOLIDATE_LEAF_COUNT,
    1,
    10_000,
  );
  const consolidateIdleCount = boundedInt(
    nonBlank(env.EVEROS_PLUGIN_CONSOLIDATE_IDLE_COUNT) ?? prefs.consolidate_idle_count,
    CONSOLIDATE_IDLE_LEAF_COUNT,
    1,
    10_000,
  );
  const consolidateIdleMs = boundedInt(
    nonBlank(env.EVEROS_PLUGIN_CONSOLIDATE_IDLE_MS) ?? prefs.consolidate_idle_ms,
    CONSOLIDATE_IDLE_MS,
    1000,
    7 * 24 * 60 * 60 * 1000,
  );
  const consolidateCheckIntervalMs = boundedInt(
    nonBlank(env.EVEROS_PLUGIN_CONSOLIDATE_CHECK_INTERVAL_MS) ?? prefs.consolidate_check_interval_ms,
    CONSOLIDATE_CHECK_INTERVAL_MS,
    0,
    24 * 60 * 60 * 1000,
  );

  return {
    assistant,
    url: normalizeUrl(nonBlank(env.EVEROS_URL) ?? nonBlank(saved.url)),
    key,
    // The subject the saved key belongs to, used only to label the user's
    // messages; it says nothing about a key given in the environment.
    subject: envKey ? null : nonBlank(saved.subject) ?? null,
    clientConfig,
    pluginConfig,
    profile,
    memory,
    lang,
    longDocuments: boolSetting(env.EVEROS_PLUGIN_LONG_DOCUMENTS, undefined, true),
    consolidateAuto,
    consolidateCount,
    consolidateIdleCount,
    consolidateIdleMs,
    consolidateCheckIntervalMs,
    dataDir: nonBlank(env.CLAUDE_PLUGIN_DATA) ?? nonBlank(env.PLUGIN_DATA) ?? path.join(home, ".everos2", "plugins", assistant),
    recallTimeoutMs: boundedInt(rawTimeout, RECALL_DEADLINE_MS, RECALL_DEADLINE_MIN_MS, RECALL_DEADLINE_MAX_MS),
    verbose: truthy(env.EVEROS_PLUGIN_VERBOSE),
    debug: truthy(env.EVEROS_PLUGIN_DEBUG),
  };
}

export function isConnected(config) {
  return Boolean(config.url && config.key);
}

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/**
 * Effective display language (`"zh"` or `"en"`): explicit `configLang` wins;
 * `"auto"` inspects candidate texts in priority order (recalled memory content
 * first, then user prompt) and picks `"zh"` when any carries CJK characters.
 */
export function resolveLang(configLang, ...texts) {
  if (configLang === "zh" || configLang === "en") return configLang;
  for (const text of texts) {
    if (typeof text === "string" && text.trim() !== "") {
      return CJK.test(text) ? "zh" : "en";
    }
  }
  return "en";
}
