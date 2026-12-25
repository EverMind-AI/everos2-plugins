import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { declaredPorts } from "../build/bindings.mjs";
import { entries, hosts, lib } from "../build/plugin-registry.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const installed = (host, name) => import(pathToFileURL(root + host + "/" + lib + name + ".js"));
// A word-boundary check misses camelCase, snake_case and re-exports.
const deployment = /cloud|self[-_ ]?hosted|hosted[-_]?review|gateway|isWorkspaceInvite|deploymentFor|redemptionRoute|usesBrowserIdentity|loginEndpoints|everos\.desktop\.key|\bevk_|\bevr-|\bspace_?name\b/i;
const oss = /\bOSS\b|(?:^|[^a-zA-Z]|[a-z])OSS(?=[^a-z]|$)|(?:^|[^a-zA-Z])(?:oss|Oss)(?=[^a-z]|$)/;
function marker(text) {
  return text.match(deployment)?.[0] ?? text.match(oss)?.[0];
}

test("public contracts and host sources cannot select deployments or parse service credentials", () => {
  for (const sample of ["cloudInvite", "getCloudSettings", "OSSClient", "useOSS", "ossInvite", "isSelfHosted",
    'key.startsWith("evk_")', 'export { cloudInvite as parse }', "EVEROS_CLOUD_WEB_URL"]) {
    assert.ok(marker(sample), sample);
  }
  const failures = [];
  for (const dir of ["ports", "core", "adapters/hosts"]) {
    for (const file of fs.readdirSync(root + dir, { recursive: true })) {
      if (!/\.(?:[cm]?js|html)$/.test(file)) continue;
      const source = fs.readFileSync(root + dir + "/" + file, "utf8");
      const path = dir + "/" + file;
      if (marker(source)) failures.push([path, marker(source)]);
      // Only identity comparisons and persisted receipts consume the opaque scope.
      if (dir !== "core" && /\bspace_?id\b/i.test(source)) failures.push([path, "raw scope"]);
      if (/\/compat\/pairing\.js/.test(source)) failures.push([path, "legacy dispatch"]);
    }
  }
  assert.deepEqual(failures, []);
});

test("bound module namespaces expose no deployment helpers, even under a service port", async () => {
  const failures = [];
  for (const [port, {operations}] of declaredPorts()) {
    const module = await import(port);
    for (const name of new Set([port, ...operations, ...Object.keys(module)])) {
      if (marker(name)) failures.push([port, name]);
    }
  }
  assert.deepEqual(failures, []);
});

test("only the installed compatibility entry keeps the old pairing API for all hosts", async () => {
  const env = { EVEROS_CLOUD_URL: "https://api.example.test", EVEROS_CLOUD_WEB_URL: "https://web.example.test/everos2" };
  const code = "Z".repeat(26);
  for (const host of Object.keys(hosts)) {
    assert.equal(entries(host).get(lib + "pairing.js"), "compat/pairing.js");
    const legacy = await installed(host, "pairing");
    const worker = await installed(host, "pairing-worker");
    assert.equal(legacy.cloudInvite, (await installed(host, "endpoints")).cloudInvite);
    assert.equal(legacy.cloudInvite("https://web.example.test/join/" + code, {}, env), code);
    assert.equal(legacy.cloudInvite("https://other.example.test/join/" + code, {}, env), false);
    assert.equal(legacy.cloudInvite("cloud", {}, env), "cloud");
    assert.equal(legacy.cloudInvite("abcdef".repeat(4) + "aa", {url:"https://other.example.test"}, env), null);
    assert.equal(legacy.reviewMarker, worker.reviewMarker);
    assert.equal("cloudInvite" in worker, false);
    for (const name of ["startPairing", "resumeApplications", "claimTargetMatches", "resumePairing"]) {
      assert.equal(typeof legacy[name], "function", host + " " + name);
    }
  }
});

test("agent-facing commands hide deployment names and preserve the original sign-in target", async () => {
  const env = { EVEROS_CLOUD_URL: "https://api.example.test", EVEROS_CLOUD_WEB_URL: "https://web.example.test/everos2" };
  const cfg = { url: "https://selected.example.test" };
  for (const host of Object.keys(hosts)) {
    const { JOIN_TOOL } = await installed(host, "onboarding-tools");
    const { resolveInvitation, signInCommand, needsLocalIdentity, publicJoinResult } = await installed(host, "onboarding-api");
    assert.equal(signInCommand, "sign-in");
    assert.match(JOIN_TOOL.description, /sign-in/);
    assert.doesNotMatch(JSON.stringify(JOIN_TOOL), /cloud|\boss\b/i);
    const resolve = code => resolveInvitation(code, cfg, undefined, env);
    assert.deepEqual(resolve(signInCommand), resolve("cloud"));
    assert.equal(resolve(signInCommand).targetUrl, env.EVEROS_CLOUD_URL);
    assert.equal(resolve(signInCommand).pair, signInCommand);
    assert.equal(resolve("connect").targetUrl, cfg.url);
    for (const code of ["sign-in", "connect", "cloud"]) assert.equal(needsLocalIdentity(code), false);
    assert.deepEqual(publicJoinResult({ space_name:"EverMind", key:"private", verifier:"secret" }), { space_name:"EverMind" });
    assert.equal(publicJoinResult({ space_name:"evk_" + "a".repeat(40) }), null);
  }
});

test("new bindings stay neutral while old requests keep their address and lookup key", async t => {
  const { claimBinding, restoreBinding, selectTarget, targetUnchanged } = await import("#everos/target");
  const { savePairing, loadPairing } = await import("#everos/pairing-store");
  const { requestContext, signInCommand } = await import("#everos/invitation");
  const { accessClaims } = await import("#everos/claims");
  const { digest } = await import("../core/onboarding/pending-join.js");
  const server = "https://api.example.test", web = "https://web.example.test";
  const env = { EVEROS_CLOUD_URL: server, EVEROS_CLOUD_WEB_URL: web };
  const legacy = await installed("codex", "registry");
  const binding = claimBinding({}, server, env);
  assert.deepEqual(binding, { server, web });
  assert.deepEqual(restoreBinding({}, binding, env), binding);
  assert.equal(restoreBinding({}, {...binding, gateway:"https://elsewhere.test"}, env), null);
  assert.equal(restoreBinding({}, binding, {...env, EVEROS_CLOUD_WEB_URL:server}), null);
  assert.equal(requestContext(signInCommand), digest("cloud"));
  assert.equal(requestContext("Z".repeat(26)), digest("Z".repeat(26)));
  const claims = accessClaims({}, server, env);
  const login = code => claims.request(code, {}, {}, env).url("codex", "challenge", false);
  assert.equal(login(signInCommand), login("cloud"));
  const selected = selectTarget({}, server, env);
  assert.equal(marker(selected.revision), undefined);
  assert.equal(targetUnchanged({}, legacy.selectTarget({}, server, env), env), true);
  assert.equal(targetUnchanged({}, selected, env), true);
  assert.equal(targetUnchanged({}, selected, {...env, EVEROS_CLOUD_WEB_URL:server}), false);

  const { tmpdir } = await import("node:os");
  const directory = fs.mkdtempSync(tmpdir() + "/everos-pair-");
  t.after(() => fs.rmSync(directory, {recursive:true,force:true}));
  const file = directory + "/verification.pair";
  const reader = await installed("codex", "application-store");
  const old = { ...legacy.claimBinding({}, server, env), verifier:"sample" };
  reader.savePrivate(file, old);
  assert.deepEqual(loadPairing(file), {...binding, verifier:"sample"});
  savePairing(file, loadPairing(file));
  assert.deepEqual(reader.readPairing(file), old);
  assert.throws(() => savePairing(file,{...old,server:web}),/target/);
  assert.deepEqual(reader.readPairing(file), old);
});
