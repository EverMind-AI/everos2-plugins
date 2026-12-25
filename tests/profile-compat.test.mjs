import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import store from "../codex/hooks/scripts/lib/profile-store.cjs";
import { loadConfig } from "../codex/hooks/scripts/lib/config.js";

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-compat-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const file = path.join(dir, "client.json");
  return { file, env: { HOME: dir, EVEROS_AUTH__CLIENT_CONFIG: file } };
}

test("read-only inspection preserves the legacy assistant's identity without migrating or binding it", t => {
  const { env: { HOME } } = home(t);
  const dir = path.join(HOME, ".config", "everos2");
  const file = path.join(dir, "client.json");
  const legacy = path.join(dir, "assistants", "codex", "client.json");
  const prior = { url: "http://localhost:8201", key: "personal", subject: "original" };
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, JSON.stringify(prior));
  assert.equal(store.hasLegacyProfile(file, "codex"), true);
  assert.equal(store.hasLegacyProfile(file, "cursor"), false);
  assert.throws(() => store.hasLegacyProfile(file, "../codex"), /assistant/);
  const selected = loadConfig({ HOME }, { assistant: "codex", readOnly: true });
  assert.equal(selected.globalFile, file);
  assert.equal(selected.clientConfig, legacy);
  assert.equal(selected.key, prior.key);
  assert.equal(selected.isCurrent(), true);
  assert.deepEqual(fs.readdirSync(dir), ["assistants"]);
  fs.writeFileSync(legacy, JSON.stringify({ ...prior, subject: "different" }));
  assert.equal(selected.isCurrent(), false);
  assert.deepEqual(fs.readdirSync(dir), ["assistants"]);
  const shared = { ...prior, key: "shared", subject: "different" };
  fs.writeFileSync(file, JSON.stringify(shared));
  fs.writeFileSync(legacy, "{}");
  const broken = loadConfig({ HOME }, { assistant: "codex", readOnly: true });
  assert.equal(broken.connectionState, "profile_error");
  assert.equal(broken.key, null);
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(shared));
  fs.writeFileSync(legacy, JSON.stringify(prior));
  const upgraded = loadConfig({ HOME }, { assistant: "codex" });
  assert.equal(upgraded.clientConfig, file);
  assert.equal(upgraded.key, prior.key);
  assert.equal(store.load(file).assistants.codex, upgraded.profile);
  assert.equal(fs.readFileSync(legacy, "utf8"), JSON.stringify(prior));
});

test("read-only inspection and freshness checks do not create or amend receipts", t => {
  const { file, env } = home(t);
  const original = { url: "http://localhost:8201", key: "personal", subject: "Cy" };
  const changed = { ...original, subject: "someone-else" };
  const receipt = file + ".approvals/codex";
  const inspect = () => loadConfig(env, { assistant: "codex", readOnly: true });
  fs.writeFileSync(file, JSON.stringify(original));
  const first = inspect();
  assert.equal(first.key, original.key);
  assert.equal(first.isCurrent(), true);
  assert.equal(fs.existsSync(file + ".approvals"), false);
  const active = loadConfig(env, { assistant: "codex" });
  const before = fs.readFileSync(receipt, "utf8");
  fs.writeFileSync(file, JSON.stringify(changed));
  const pending = inspect();
  assert.equal(pending.key, null);
  assert.equal(pending.connectionState, "needs_confirmation");
  assert.equal(pending.isCurrent(), true);
  fs.writeFileSync(file, JSON.stringify({ ...changed, key: "another" }));
  assert.equal(pending.isCurrent(), false);
  assert.equal(active.isCurrent(), false);
  assert.equal(fs.readFileSync(receipt, "utf8"), before);
  // An explicitly pinned selection wins. Checking it cannot backfill its receipt.
  fs.writeFileSync(file, JSON.stringify({ current: "default", profiles: { default: original, other: changed },
    assistants: { codex: "other" } }));
  assert.equal(active.isCurrent(), false);
  const pinned = inspect();
  assert.equal(pinned.profile, "other");
  assert.equal(pinned.subject, changed.subject);
  assert.equal(pinned.isCurrent(), true);
  assert.equal(fs.readFileSync(receipt, "utf8"), before);
  fs.unlinkSync(receipt);
  assert.equal(pinned.isCurrent(), true);
  assert.equal(fs.existsSync(receipt), false);
});

test("a key without an address cannot select or migrate a legacy installation", t => {
  const { env: { HOME } } = home(t);
  const global = path.join(HOME, ".config", "everos2");
  const legacy = path.join(global, "assistants", "codex", "client.json");
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  const saved = JSON.stringify({ url: "http://127.0.0.1:8100", key: "previous", subject: "original" });
  fs.writeFileSync(legacy, saved);
  const selected = loadConfig({ HOME, EVEROS_KEY: "new-unbound-key" });
  assert.equal(selected.key, null);
  assert.equal(selected.url, null);
  assert.match(selected.profileError, /EVEROS_URL/);
  assert.deepEqual(fs.readdirSync(global), ["assistants"]);
  assert.equal(fs.readFileSync(legacy, "utf8"), saved);
});

test("a legacy rewrite can recover only an exact binding using existing assistant receipts", t => {
  const { file, env } = home(t);
  store.write(file, { url: "http://localhost:8200", key: "first", spaceId: "a", env });
  store.write(file, { url: "http://localhost:8201", key: "second", profile: "studio", env });
  store.update(file, d => { d.assistants.codex = "default"; });
  const { current, profiles } = JSON.parse(fs.readFileSync(file));
  const rewrite = () => fs.writeFileSync(file, JSON.stringify({ current, profiles }));
  assert.equal(profiles[current].key, "second");
  assert.deepEqual(fs.readdirSync(file + ".approvals"), ["codex"]);
  const known = fs.readFileSync(file + ".approvals/codex", "utf8").trim();
  assert.equal(known, store.fingerprint("default", profiles.default));
  rewrite();
  assert.equal(loadConfig(env).key, "first");
  assert.equal(loadConfig(env).spaceId, "a");
  // Missing metadata cannot be reconstructed from a hash. Only this host
  // pauses. No new key is contacted for verification without consent.
  delete profiles.default.space_id;
  rewrite();
  assert.equal(loadConfig(env).key, null);
  assert.ok(loadConfig(env).needsApproval);
  assert.equal(loadConfig(env, { assistant: "cursor" }).key, "second");
  profiles.default.space_id = "a";
  profiles.default.key = "different";
  rewrite();
  assert.equal(loadConfig(env).key, null);
  assert.equal(loadConfig(env).connectionState, "needs_confirmation");
  assert.deepEqual(fs.readdirSync(file + ".approvals").sort(), ["codex", "cursor"]);
});

test("default readers stay unbound and a stale assistant copy cannot override a changed identity", t => {
  const { env } = home(t);
  delete env.EVEROS_AUTH__CLIENT_CONFIG;
  const dir = path.join(env.HOME, ".config/everos2");
  const file = path.join(dir, "client.json");
  store.write(file, { url: "http://localhost:8200", key: "original", env });
  assert.equal(loadConfig(env).key, "original");
  const storeFile = () => JSON.parse(fs.readFileSync(file));
  const { current, profiles } = storeFile();
  fs.writeFileSync(file, JSON.stringify({ current, profiles }));
  assert.equal(store.load(file).assistants.codex, undefined);
  const old = path.join(dir, "assistants", "codex", "client.json");
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, JSON.stringify(profiles.default));
  profiles.default.key = "changed";
  fs.writeFileSync(file, JSON.stringify({ current, profiles }));
  assert.equal(loadConfig(env).connectionState, "needs_confirmation");
  assert.equal(loadConfig(env).key, null);
  assert.ok(!storeFile().assistants);
});

test("existing explicit binding replaces an older receipt before legacy rewrite", t => {
  const { file, env } = home(t);
  const profiles = {
    first: { url: "http://localhost:8200", key: "first" },
    second: { url: "http://localhost:8201", key: "second" },
  };
  const rewrite = extra => fs.writeFileSync(file, JSON.stringify({ current: "first", profiles, ...extra }));
  rewrite({});
  assert.equal(loadConfig(env).key, "first");
  rewrite({ assistants: { codex: "second" } });
  assert.equal(loadConfig(env).key, "second");
  rewrite({});
  assert.equal(loadConfig(env).key, "second");
  assert.equal(loadConfig(env, { assistant: "cursor" }).key, "first");
});

test("a stale empty legacy lock does not block future writes", t => {
  const { file, env } = home(t);
  fs.mkdirSync(file + ".profiles-lock");
  fs.utimesSync(file + ".profiles-lock", new Date(0), new Date(0));
  store.write(file, { url: "http://localhost:8200", key: "first", env });
  assert.equal(store.load(file).profiles.default.key, "first");
});

test("a second join reads the committed profile after waiting for another process", { timeout: 10000 }, async t => {
  const { file } = home(t);
  const source = fileURLToPath(new URL("../codex/hooks/scripts/lib/profile-store.cjs", import.meta.url));
  const child = spawn(process.execPath, ["-e", `
    const store = require(process.argv[1]), file = process.argv[2];
    store.withJoinLock(file, null, async () => {
      console.log("ready");
      await new Promise(done => process.stdin.once("data", done));
      store.write(file, { url: "http://localhost:8200", key: "first", env: {} });
      process.stdin.destroy();
    });
  `, source, file]);
  t.after(() => { if (child.exitCode == null) child.kill(); });
  const exited = once(child, "exit");
  await once(child.stdout, "data");
  const waiting = store.withJoinLock(file, null, () => store.load(file).profiles.default.key);
  child.stdin.end("continue");
  assert.equal(await waiting, "first");
  assert.equal((await exited)[0], 0);
  assert.ok(!fs.existsSync(file + ".join-lock"));
});

test("simultaneous first hooks see the same complete fingerprint, never a pending switch", async t => {
  const { env: { HOME } } = home(t);
  const module = new URL("../codex/hooks/scripts/lib/config.js", import.meta.url).href;
  const threads = 5, trials = 12, gates = new SharedArrayBuffer(4 * trials);
  const files = Array.from({length:trials}, (_,i) => path.join(HOME, i + ".json"));
  const target = { url:"https://test.invalid", key:"fixture", subject:"member", space_id:"instance" };
  for (const file of files) {
    fs.writeFileSync(file, JSON.stringify({default:"same",current:"same",profiles:{same:target}}));
  }
  const tasks = Array.from({length:threads}, () => {
    const child = new Worker(`(async () => {
      const { workerData } = await import("node:worker_threads");
      const { loadConfig } = await import(workerData.module);
      const { files, gates, threads, HOME } = workerData;
      const counts = new Int32Array(gates);
      for (const [i,file] of files.entries()) {
        if (Atomics.add(counts,i,1) === threads - 1) Atomics.notify(counts,i);
        let seen;
        while ((seen = Atomics.load(counts,i)) < threads) {
          if (Atomics.wait(counts,i,seen,5000) === "timed-out") throw Error("First-use barrier timed out");
        }
        const config = loadConfig({HOME,EVEROS_AUTH__CLIENT_CONFIG:file});
        if (config.needsApproval || !config.key || !config.isCurrent()) throw Error("Inconsistent first use");
      }
    })()`, { eval:true, workerData:{module,files,gates,threads,HOME} });
    return once(child, "exit").then(([status]) => assert.equal(status,0));
  });
  await Promise.all(tasks);
  for (const file of files) {
    const dir = file + ".approvals";
    assert.deepEqual(fs.readdirSync(dir), ["codex"]);
    assert.equal(fs.readFileSync(path.join(dir,"codex"),"utf8").trim(), store.fingerprint("same", target));
  }
  // A pre-existing unreadable identity must never be silently adopted.
  const receipt = path.join(files[0]+".approvals","codex");
  fs.writeFileSync(receipt,"");
  assert.ok(loadConfig({HOME,EVEROS_AUTH__CLIENT_CONFIG:files[0]}).needsApproval);
  assert.equal(fs.readFileSync(receipt,"utf8"),"");
});
