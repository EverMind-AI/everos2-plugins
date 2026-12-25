import store from "../hooks/scripts/lib/profile-store.cjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, normalizeUrl, isLoopback, isConnected, resolveLang } from "../hooks/scripts/lib/config.js";
import { tempDir } from "./helpers/run-hook.js";

function home(client, plugin) {
  const dir = tempDir();
  if (client !== undefined || plugin !== undefined) {
    fs.mkdirSync(path.join(dir, ".config", "everos2"), { recursive: true });
  }
  if (client !== undefined) {
    fs.writeFileSync(path.join(dir, ".config", "everos2", "client.json"), typeof client === "string" ? client : JSON.stringify(client));
  }
  if (plugin !== undefined) {
    fs.writeFileSync(path.join(dir, ".config", "everos2", "plugin.json"), typeof plugin === "string" ? plugin : JSON.stringify(plugin));
  }
  const pending = loadConfig({ HOME: dir });
  if (pending.needsApproval) store.approve(pending.clientConfig, "claude-code", pending.needsApproval);
  return dir;
}

test("the client configuration under HOME is read by default", () => {
  const dir = home({ url: "http://127.0.0.1:8200/", key: "evk_a", subject: "alice" });
  const config = loadConfig({ HOME: dir });
  assert.equal(config.url, "http://127.0.0.1:8200");
  assert.equal(config.key, "evk_a");
  assert.equal(config.subject, "alice");
  assert.equal(config.clientConfig, path.join(dir, ".config", "everos2", "client.json"));
  assert.equal(isConnected(config), true);
});

test("EVEROS_AUTH__CLIENT_CONFIG names another file, as it does for the engine", () => {
  const dir = home();
  const file = path.join(dir, "elsewhere.json");
  fs.writeFileSync(file, JSON.stringify({ url: "http://h:1", key: "evk_b" }));
  const first = loadConfig({ HOME: dir, EVEROS_AUTH__CLIENT_CONFIG: file });
  assert.equal(first.key, "evk_b");
  assert.equal(first.needsApproval, null);
  const config = loadConfig({ HOME: dir, EVEROS_AUTH__CLIENT_CONFIG: file });
  assert.equal(config.url, "http://h:1");
  assert.equal(config.key, "evk_b");
  assert.equal(loadConfig({ HOME: dir, EVEROS_AUTH__CLIENT_CONFIG: "~/elsewhere.json" }).key, "evk_b");
});

test("EVEROS_URL and EVEROS_KEY beat the file; a blank one does not", () => {
  const dir = home({ url: "http://a:1", key: "evk_file", subject: "alice" });
  const config = loadConfig({ HOME: dir, EVEROS_URL: "b:2", EVEROS_KEY: "evk_env" });
  assert.equal(config.url, "http://b:2");
  assert.equal(config.key, "evk_env");
  assert.equal(config.subject, null, "the saved subject is not the env key's");
  const blank = loadConfig({ HOME: dir, EVEROS_URL: "  ", EVEROS_KEY: "" });
  assert.equal(blank.url, "http://a:1");
  assert.equal(blank.key, "evk_file");
});

test("the current profile is read; EVEROS_PROFILE picks another; a missing one is nothing", () => {
  const dir = home({
    current: "work",
    profiles: {
      work: { url: "http://w:1", key: "evk_w", subject: "ana" },
      test: { url: "http://t:2", key: "evk_t" },
    },
    url: "http://w:1",
    key: "evk_w",
  });
  const work = loadConfig({ HOME: dir });
  assert.deepEqual([work.url, work.key, work.subject, work.profile], ["http://w:1", "evk_w", "ana", "work"]);
  const test_ = loadConfig({ HOME: dir, EVEROS_PROFILE: "test" });
  assert.deepEqual([test_.url, test_.key, test_.subject], ["http://t:2", "evk_t", null]);
  assert.equal(isConnected(loadConfig({ HOME: dir, EVEROS_PROFILE: "gone" })), false);
});

test("the flat form is the profile default", () => {
  const dir = home({ url: "http://a:1", key: "evk_a" });
  assert.equal(loadConfig({ HOME: dir }).profile, "default");
  assert.equal(loadConfig({ HOME: dir, EVEROS_PROFILE: "default" }).key, "evk_a");
  assert.equal(isConnected(loadConfig({ HOME: dir, EVEROS_PROFILE: "test" })), false);
});

test("a missing or broken file is not connected, never a throw", () => {
  assert.equal(isConnected(loadConfig({ HOME: home() })), false);
  assert.equal(isConnected(loadConfig({ HOME: home("{not json") })), false);
  assert.equal(isConnected(loadConfig({ HOME: home(["a"]) })), false);
  assert.equal(isConnected(loadConfig({ HOME: home({ url: "http://a:1" }) })), false);
});

test("normalizeUrl adds a scheme, keeps a path prefix, drops trailing slashes and refuses junk", () => {
  assert.equal(normalizeUrl("127.0.0.1:8200"), "http://127.0.0.1:8200");
  assert.equal(normalizeUrl("https://mem.example.com/everos/"), "https://mem.example.com/everos");
  assert.equal(normalizeUrl("ftp://x"), null);
  assert.equal(normalizeUrl("http://"), null);
  assert.equal(normalizeUrl(""), null);
});

test("isLoopback recognises loopback hosts only", () => {
  assert.equal(isLoopback("http://127.0.0.1:8200"), true);
  assert.equal(isLoopback("http://localhost:8200"), true);
  assert.equal(isLoopback("http://[::1]:8200"), true);
  assert.equal(isLoopback("http://192.0.2.1:8200"), false);
  assert.equal(isLoopback("not a url"), false);
});

test("the data dir is the host's plugin data dir, else under HOME", () => {
  const dir = home();
  assert.equal(loadConfig({ HOME: dir, CLAUDE_PLUGIN_DATA: "/d" }).dataDir, "/d");
  assert.equal(loadConfig({ HOME: dir }).dataDir, path.join(dir, ".everos2", "plugins", "claude-code"));
});

test("both memory modes share a 15s recall deadline and honor the timeout override", () => {
  const dir = home();
  for (const memory of ["all", "agent_memory"]) {
    const env = { HOME: dir, EVEROS_PLUGIN_MEMORY: memory };
    assert.equal(loadConfig(env).recallTimeoutMs, 15000);
    assert.equal(loadConfig({ ...env, EVEROS_PLUGIN_RECALL_TIMEOUT_MS: "5000" }).recallTimeoutMs, 5000);
    assert.equal(loadConfig({ ...env, EVEROS_PLUGIN_RECALL_TIMEOUT_MS: "soon" }).recallTimeoutMs, 15000);
  }
  assert.equal(loadConfig({ HOME: dir, EVEROS_PLUGIN_RECALL_TIMEOUT_MS: "1" }).recallTimeoutMs, 500);
  assert.equal(loadConfig({ HOME: dir, EVEROS_PLUGIN_RECALL_TIMEOUT_MS: "99999" }).recallTimeoutMs, 25000);
});

test("plugin.json sets memory mode and language; env vars win and bad values fall back safely", () => {
  const dir = home({ url: "http://127.0.0.1:8200", key: "evk_a" }, { memory: "agent_memory", lang: "zh" });
  const fromFile = loadConfig({ HOME: dir });
  assert.equal(fromFile.memory, "agent_memory");
  assert.equal(fromFile.lang, "zh");
  assert.equal(fromFile.pluginConfig, path.join(dir, ".config", "everos2", "plugin.json"));

  const overridden = loadConfig({ HOME: dir, EVEROS_PLUGIN_MEMORY: "all", EVEROS_PLUGIN_LANG: "en" });
  assert.equal(overridden.memory, "all");
  assert.equal(overridden.lang, "en");

  const customPath = path.join(dir, "custom-plugin.json");
  fs.writeFileSync(customPath, JSON.stringify({ memory: "AGENT_MEMORY", lang: "ZH" }));
  const custom = loadConfig({ HOME: dir, EVEROS_PLUGIN_CONFIG: "~/custom-plugin.json" });
  assert.equal(custom.memory, "agent_memory");
  assert.equal(custom.lang, "zh");

  const invalid = loadConfig({ HOME: home(undefined, "{broken"), EVEROS_PLUGIN_MEMORY: "bogus", EVEROS_PLUGIN_LANG: "fr" });
  assert.equal(invalid.memory, "all");
  assert.equal(invalid.lang, "auto");
});

test("resolveLang honors explicit zh/en and auto-detects CJK from recalled content before user prompt", () => {
  assert.equal(resolveLang("zh", "English memory", "English prompt"), "zh");
  assert.equal(resolveLang("en", "\u4e2d\u6587\u8bb0\u5fc6", "\u4e2d\u6587\u63d0\u95ee"), "en");
  assert.equal(resolveLang("auto", "\u8fd9\u662f\u4e2d\u6587\u7ea6\u675f", "english prompt"), "zh");
  assert.equal(resolveLang("auto", "", "\u8bf7\u5e2e\u6211\u6539\u4e00\u4e0b"), "zh");
  assert.equal(resolveLang("auto", "Use ruff for linting.", "please check lint"), "en");
  assert.equal(resolveLang("auto", "", ""), "en");
});
