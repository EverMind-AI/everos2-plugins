import store from "./profile-store.cjs";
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
  SEARCH_TIERS,
  SEARCH_TRACKS,
  RECALL_DEADLINE_MAX_MS,
  RECALL_DEADLINE_MIN_MS,
  RECALL_DEADLINE_MS,
} from "../ports/constants.js";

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
 * Where the engine is, which key to show, and user plugin preferences:
 *
 * - Connection: explicit overrides, then a binding, legacy assistant file or shared `~/.config/everos2/client.json`
 *   (or `EVEROS_AUTH__CLIENT_CONFIG`). Read on every hook so connecting takes
 *   effect without restarting the host.
 * - Plugin preferences: `EVEROS_PLUGIN_MEMORY` / `EVEROS_PLUGIN_LANG`, else
 *   `~/.config/everos2/plugin.json` (or `EVEROS_PLUGIN_CONFIG`), else defaults
 *   (`memory: "all"`, `lang: "auto"`). Kept separate from `client.json` so keys
 *   and user preferences never share one file.
 * Pass readOnly for inspection. Resolve the existing identity and check prior
 * approvals without migrating a legacy file or writing a new approval.
 */
export function loadConfig(env = process.env, {
  independent = false, assistant = AGENT_NAME, useDefault = false, readOnly = false,
} = {}) {
  const home = nonBlank(env.HOME) ?? nonBlank(env.USERPROFILE) ?? os.homedir();
  const file = expandHome(nonBlank(env.EVEROS_AUTH__CLIENT_CONFIG) ?? DEFAULT_CLIENT_CONFIG, home);
  const envKey = nonBlank(env.EVEROS_KEY);
  const envUrl = nonBlank(env.EVEROS_URL);
  const explicit = nonBlank(env.EVEROS_PROFILE);
  if (independent && (envKey || envUrl || explicit || nonBlank(env.EVEROS_AUTH__CLIENT_CONFIG))) {
    throw new Error("Unset the explicit EverOS profile, config, URL and key before connecting independently.");
  }
  let selected, profileError;
  try {
    if (explicit && (envKey || envUrl)) throw new Error("Choose EVEROS_PROFILE or a URL and key.");
    // Reject an incomplete override before selection can migrate a legacy
    // installation or remember any host binding.
    if (envKey && !envUrl) throw new Error("Set EVEROS_URL and EVEROS_KEY together to change service.");
    if (envUrl && !normalizeUrl(envUrl)) throw new Error("Invalid service URL.");
    selected = store.select(file, assistant, env, independent, useDefault, readOnly);
  } catch (err) {
    profileError = err.message;
    selected = { file, name: explicit || "default", entry: {} };
  }
  const { file: clientConfig, name: profile, entry: saved, pending } = selected;
  const url = normalizeUrl(envUrl ?? saved.url);
  if (envUrl && !envKey && saved.key && url !== normalizeUrl(saved.url)) {
    profileError = "Set EVEROS_URL and EVEROS_KEY together to change service.";
  }
  if (!url && (saved.url || envUrl)) profileError = "Invalid service URL.";
  const key = pending || profileError ? null : envKey ?? nonBlank(saved.key) ?? null;
  const pluginConfig = expandHome(nonBlank(env.EVEROS_PLUGIN_CONFIG) ?? DEFAULT_PLUGIN_CONFIG, home);
  const prefs = readJsonObject(pluginConfig);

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
    url, independent, profileError, envKey: Boolean(envKey), useDefault,
    connectionState: profileError ? "profile_error" : pending ? "needs_confirmation"
      : url && key ? "configured" : "not_configured",
    globalFile: selected.globalFile,
    profileSnapshot: selected.snapshot,
    // A captured hook or delayed result belongs only to its starting identity.
    isCurrent() {
      const now = loadConfig(env, { independent, assistant, useDefault, readOnly: true });
      // An independent request has no key yet. A change to the source
      // binding or default must still invalidate its outstanding consent.
      // Keys awaiting confirmation are both hidden. Compare the target
      // fingerprints too, so a pending choice cannot authorize a changed key.
      return !profileError && !now.profileError && now.needsApproval === pending &&
        (!independent || now.profileSnapshot === selected.snapshot) &&
        now.url === url && now.key === key &&
        now.profile === profile && now.clientConfig === clientConfig &&
        now.subject === this.subject && now.spaceId === this.spaceId;
    },
    needsApproval: profileError ? null : pending,
    spaceId: envKey ? null : nonBlank(saved.space_id) ?? null,
    key,
    // The subject the saved key belongs to, used only to label the user's
    // messages; it says nothing about a key given in the environment.
    subject: envKey ? null : nonBlank(saved.subject) ?? null,
    clientConfig,
    pluginConfig,
    profile,
    memory,
    tier: pickChoice(nonBlank(env.EVEROS_PLUGIN_TIER) ?? prefs.tier, SEARCH_TIERS, "medium"),
    track: pickChoice(nonBlank(env.EVEROS_PLUGIN_TRACK) ?? prefs.track, SEARCH_TRACKS, "work"),
    lang,
    longDocuments: boolSetting(env.EVEROS_PLUGIN_LONG_DOCUMENTS, undefined, true),
    consolidateAuto,
    consolidateCount,
    consolidateIdleCount,
    consolidateIdleMs,
    consolidateCheckIntervalMs,
    linkDir: path.join(home, ".everos2", "project-links"),
    dataDir: nonBlank(env.CLAUDE_PLUGIN_DATA) ?? nonBlank(env.PLUGIN_DATA) ?? path.join(home, ".everos2", "plugins", assistant),
    recallTimeoutMs: boundedInt(rawTimeout, RECALL_DEADLINE_MS, RECALL_DEADLINE_MIN_MS, RECALL_DEADLINE_MAX_MS),
    verbose: truthy(env.EVEROS_PLUGIN_VERBOSE),
    debug: truthy(env.EVEROS_PLUGIN_DEBUG),
  };
}

export function isConnected(config) {
  return Boolean(config.url && config.key);
}

// A saved document's language need not match the interface used to read it.
export function resolvePromptLang(configLang, uiLocale, env = process.env) {
  if (configLang === "zh" || configLang === "en") return configLang;
  const ui = typeof uiLocale === "string" && /^(zh|en)(?:[-_.]|$)/i.exec(uiLocale.trim());
  if (ui) return ui[1].toLowerCase();
  let locale = env?.LC_ALL || env?.LC_MESSAGES || env?.LANG;
  if (!locale && env === process.env) {
    try { locale = Intl.DateTimeFormat().resolvedOptions().locale; } catch { /* No locale data. */ }
  }
  return /^zh(?:[-_.]|$)/i.test(locale ?? "") ? "zh" : "en";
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

// Keep the source of local overrides private. Callers only need to know
// which parts of the selected identity are fixed, never the key itself.
export function overrides(env = process.env) {
  const set = key => Boolean(env[key]?.trim());
  return { file:set("EVEROS_AUTH__CLIENT_CONFIG"), profile:set("EVEROS_PROFILE"),
    key:set("EVEROS_KEY"), address:set("EVEROS_URL"), notice:Boolean(env.EVEROS_URL || env.EVEROS_KEY) };
}
export const fixedProfile = env => {
  const { file, profile, key, address } = overrides(env);
  return file || profile || key || address;
};
