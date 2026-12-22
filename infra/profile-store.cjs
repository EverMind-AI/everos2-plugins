// This store is also used by Electron. Keep the lock and fingerprints identical
// to everos.common.client_config so a CLI update cannot lose a plugin binding.
const { selectedProfile, writePlan } = require("../core/connection/profile-policy.cjs");
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const text = v => typeof v === "string" && v.trim();
const object = v => v && typeof v === "object" && !Array.isArray(v);
const valid = v => object(v) && text(v.url) && text(v.key);
const fields = ["url", "key", "subject", "space_id"];
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clone = value => Object.assign(Object.create(null), value);

function nameOf(name) {
  if (!text(name) || name.trim() !== name || [...name].length > 128 ||
      /[\p{C}\p{Z}]/u.test(name.replaceAll(" ", "")) || ["__proto__", "prototype", "constructor"].includes(name)) {
    throw new Error("Invalid profile name.");
  }
  return name;
}

function load(file) {
  let d = {};
  try { d = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw new Error("Unreadable client configuration.");
  }
  if (!object(d) || ("profiles" in d && !object(d.profiles)) || ("assistants" in d && !object(d.assistants))) {
    throw new Error("Invalid client configuration.");
  }
  if ("default" in d && "current" in d && d.default !== d.current) {
    throw new Error("Conflicting default and current profiles. Review both targets, then use everos profile use NAME --repair.");
  }
  const profiles = clone(d.profiles);
  if (!d.profiles && ("url" in d || "key" in d) && !valid(d)) throw new Error("Incomplete client configuration.");
  if (!d.profiles && valid(d)) profiles.default = Object.fromEntries(fields.filter(k => k in d).map(k => [k, d[k]]));
  const assistants = clone(d.assistants);
  for (const [name, entry] of Object.entries(profiles)) {
    nameOf(name);
    if (!valid(entry)) throw new Error("Invalid profile URL or key.");
  }
  Object.values(assistants).forEach(nameOf);
  const selected = "default" in d ? d.default : "current" in d ? d.current : (profiles.default ? "default" : null);
  if (selected !== null) nameOf(selected);
  if (!d.assistants && d.profiles && "current" in d) {
    recoverBindings(file, profiles, selected, assistants);
  }
  delete d.current;
  return { ...d, default: selected, profiles, assistants };
}

function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomBytes(10).toString("hex") + ".tmp";
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, value); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

// A legacy writer can discard "assistants". Existing receipts identify an
// exact target, but cannot reconstruct a missing subject or space ID.
function recoverBindings(file, profiles, current, assistants) {
  let hosts;
  try { hosts = fs.readdirSync(file + ".approvals"); }
  catch (error) {
    if (error.code === "ENOENT") return;
    throw new Error("Cannot read previous EverOS connections.");
  }
  const targets = new Map();
  for (const [name, profile] of Object.entries(profiles)) {
    const hash = fingerprint(name, profile);
    targets.set(hash, targets.has(hash) ? null : name);
  }
  for (const host of hosts) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(host)) continue;
    let previous;
    try { previous = remembered(file, host); }
    catch { continue; } // select() blocks only the affected assistant.
    const name = targets.get(previous);
    if (name && name !== current) assistants[host] = name;
  }
}

// Same mkdir protocol as the CLI and Hermes. A reaper must win unlink of the
// exact dead owner's token before it can remove that directory. Never rm -r.
function reap(lock) {
  try {
    const st = fs.lstatSync(lock);
    if (!st.isDirectory()) return;
    const names = fs.readdirSync(lock);
    if (names.length === 0) {
      if (Date.now() - st.mtimeMs < 60000) return;
    } else {
      const match = names.length === 1 && /^([1-9][0-9]{0,9})-[0-9a-f]{24}$/.exec(names[0]);
      if (!match) return;
      try { process.kill(Number(match[1]), 0); return; }
      catch (e) { if (e.code !== "ESRCH") return; }
      fs.unlinkSync(path.join(lock, names[0]));
    }
    fs.rmdirSync(lock);
  } catch { /* The owner or another contender moved first. */ }
}

function acquire(lock) {
  try { fs.mkdirSync(lock, {mode: 0o700}); }
  catch (e) {
    if (e.code !== "EEXIST") throw e;
    reap(lock);
    return null;
  }
  const owner = path.join(lock, process.pid + "-" + randomBytes(12).toString("hex"));
  try { fs.writeFileSync(owner, "", {mode:0o600, flag:"wx"}); }
  catch (e) { fs.rmdirSync(lock); throw e; }
  return () => { fs.unlinkSync(owner); fs.rmdirSync(lock); };
}

// Only an identical in-flight attempt is excluded during verification. Never
// queue a duplicate grant, or write the invite or a key to its marker.
async function withSubmission(file, id, run) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid submission identifier");
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  const marker = file + "." + id + ".redeeming";
  const release = acquire(marker) ?? acquire(marker); // retry once after reaping a dead owner
  if (!release) throw new Error("A request is already in progress. Check EverOS status.");
  try { return await run(); } finally { release(); }
}

async function withJoinLock(file, signal, run) {
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  const until = Date.now() + 15000;
  while (!signal?.aborted && Date.now() < until) {
    const release = acquire(file + ".join-lock");
    if (release) {
      try { return await run(); } finally { release(); }
    }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error("A connection is in progress. Check EverOS status before retrying.");
}

function withProfiles(file, run) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let release;
  for (let tries = 0; !(release = acquire(file + ".profiles-lock")); tries++) {
    if (tries >= 100) throw new Error("Client configuration busy. Retry later.");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  try { return run(load(file)); }
  finally { release(); }
}

function update(file, change) {
  return withProfiles(file, data => {
    const result = change(data);
    for (const [name, entry] of Object.entries(data.profiles)) {
      nameOf(name);
      if (!valid(entry)) throw new Error("Invalid profile URL or key.");
    }
    // Keep the flat mirror for pre-profile readers, never leak an inactive key.
    const active = data.default === null ? {} : data.profiles[data.default] ?? {};
    for (const k of fields) {
      delete data[k];
      if (k in active) data[k] = active[k];
    }
    data.current = data.default;
    // Preserve the same receipt format as older readers. A pinned entry
    // needs a receipt even if the assistant has not yet run after a CLI edit.
    for (const [host, name] of Object.entries(data.assistants)) {
      const entry = data.profiles[name];
      if (!entry) continue;
      const tag = fingerprint(name, entry);
      if (!approved(file, host, tag)) approve(file, host, tag);
    }
    atomic(file, JSON.stringify(data, null, 2) + "\n");
    return result;
  });
}

function fingerprint(name, profile) {
  return digest([name, ...fields.map(k => profile[k] || "")]);
}

function checkHost(host) {
  if (typeof host !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(host)) throw new Error("Invalid assistant.");
}

function legacyProfilePath(file, host) {
  checkHost(host);
  return path.join(path.dirname(file), "assistants", host, "client.json");
}

function hasLegacyProfile(file, host) {
  return fs.existsSync(legacyProfilePath(file, host));
}

function receipt(file, host) {
  checkHost(host);
  return path.join(file + ".approvals", host);
}

// The host has no previous target on an upgrade. Only a different saved
// fingerprint requires a switch decision. Preserve existing receipts.
function remembered(file, host) {
  try { return fs.readFileSync(receipt(file, host), "utf8").trim(); }
  catch (e) { if (e.code === "ENOENT") return null; throw new Error("Cannot read the previous connection."); }
}

function approved(file, host, target) {
  try { return fs.readFileSync(receipt(file, host), "utf8").trim() === target; }
  catch { return false; }
}

function approve(file, host, target) {
  atomic(receipt(file, host), target + "\n");
}

function rememberBinding(file, host, name, tag) {
  if (approved(file, host, tag)) return;
  // A stale reader must not overwrite a more recent selection.
  withProfiles(file, data => {
    const entry = data.profiles[name];
    if (data.assistants[host] !== name || !entry || fingerprint(name, entry) !== tag)
      throw new Error("The selected connection changed. Check status again.");
    approve(file, host, tag);
  });
}

function rememberInitial(file, host, tag, readOnly) {
  const previous = remembered(file, host);
  if (previous !== null) return previous === tag;
  if (readOnly) return true;
  try {
    // Every hook can be the first reader. Publish a complete receipt via
    // rename under the existing writer lock, never an empty final file.
    return withProfiles(file, data => {
      const name = data.assistants[host] || data.default;
      const entry = data.profiles[name];
      if (!entry || fingerprint(name, entry) !== tag) return false;
      const current = remembered(file, host);
      if (current !== null) return current === tag;
      approve(file, host, tag);
      return true;
    });
  } catch (e) {
    // Read-only installations can still use an existing, unchanged profile.
    if (["EROFS", "EACCES", "EPERM"].includes(e.code)) return true;
    throw new Error("Could not read the saved connection.");
  }
}

// Rotate only a verified identity. Hosts that used a different identity
// keep their switch prompt. Profile names and explicit bindings stay intact.
function replaceReceipts(file, name, previous, entry) {
  const old = fingerprint(name, previous);
  const dir = path.dirname(receipt(file, "codex"));
  if (!fs.existsSync(dir)) return;
  for (const host of fs.readdirSync(dir)) {
    if (/^[a-z][a-z0-9-]{0,63}$/.test(host) && approved(file, host, old)) {
      approve(file, host, fingerprint(name, entry));
    }
  }
}

function nextName(profiles, stem) {
  let name = nameOf(stem);
  for (let n = 2; name in profiles; n++) name = stem.slice(0, 115) + "-" + n;
  return name;
}

// An explicit binding wins over an older per-assistant file. A damaged or
// missing binding is an error, never permission to use a different identity.
function select(file, host, env, independent, useDefault = false, readOnly = false) {
  const explicit = text(env.EVEROS_PROFILE);
  const pinned = text(env.EVEROS_AUTH__CLIENT_CONFIG);
  const override = explicit || (text(env.EVEROS_KEY) && text(env.EVEROS_URL));
  const old = legacyProfilePath(file, host);
  const global = load(file);
  const bound = !useDefault && global.assistants[host];
  const legacy = !useDefault && !override && !pinned && !bound && !independent &&
    fs.existsSync(old) && remembered(file, host) === null;
  const data = legacy ? load(old) : global;
  // Import the single historical host binding only. Retain the original
  // file for old clients. Broken mappings are never replaced by a default.
  if (legacy && !readOnly) {
    const item = data.profiles[data.default];
    if (item && Object.keys(data.profiles).length === 1) {
      update(file, pool => {
        if (pool.assistants[host]) return;
        const name = Object.keys(pool.profiles).find(k =>
          fields.every(field => pool.profiles[k][field] === item[field])) ?? nextName(pool.profiles, host);
        pool.profiles[name] ??= item;
        pool.assistants[host] = name;
      });
      return select(file, host, env, independent, useDefault);
    }
  }
  const source = legacy ? old : file;
  const name = selectedProfile({ independent, explicit, override, bound, defaultName: data.default })
    ?? nextName(data.profiles, host);
  nameOf(name);
  const entry = !independent && (explicit || bound || data.default) ? data.profiles[name] : undefined;
  if (!entry && !independent && !override && (bound || data.default || legacy)) {
    throw new Error("The selected profile is missing. Repair the binding before connecting.");
  }
  const tag = entry && fingerprint(name, entry);
  const remember = tag && !useDefault && !explicit && !text(env.EVEROS_KEY) && !legacy;
  if (remember && bound && !readOnly) rememberBinding(source, host, name, tag);
  const pending = remember && !bound && !rememberInitial(source, host, tag, readOnly);
  return { file: source, name, entry: entry || {}, pending: pending ? tag : null,
    snapshot: snapshot(global, host, name, legacy ? data : null), legacy, globalFile: file };
}

function snapshot(data, host, name, prior = null) {
  const bound = data.assistants[host];
  return digest([bound || data.default, bound, data.profiles[name], data.profiles[bound || data.default], prior]);
}

function write(file, { url, key, subject, spaceId, deviceReceipt, profile, env = process.env,
  assistant, independent = false, expected, authorized = false, globalFile = file, recover = false }) {
  if (!text(url) || !text(key)) throw new Error("Missing profile URL or key.");
  const explicit = text(env.EVEROS_PROFILE);
  const legacy = globalFile !== file;
  const saved = update(globalFile, data => {
    let name = nameOf(profile || explicit || data.default || "default");
    if (expected && snapshot(data, assistant, name, legacy ? load(file) : null) !== expected) {
      throw new Error("The connection changed before saving. Start again.");
    }
    const previous = data.profiles[name];
    const { action, changed, replacing } = writePlan({
      previous, url, key, subject, spaceId, assistant, explicit, recover, legacy, independent, defaultName: data.default,
    });
    if (action === "inactive") {
      const fresh = nextName(data.profiles, assistant);
      const entry = { url, key, subject: subject ?? null };
      if (spaceId) entry.space_id = spaceId;
      if (deviceReceipt) entry.device_receipt = deviceReceipt;
      data.profiles[fresh] = entry;
      return { name: fresh, entry, inactive: true };
    }
    if (action === "assistant") {
      name = nextName(data.profiles, previous || legacy ? assistant : name);
      data.assistants[assistant] = name;
    } else if (action === "default") {
      data.default = name;
    }
    const entry = { ...data.profiles[name], url, key, subject: subject ?? null };
    if (changed) delete entry.device_receipt;
    if (deviceReceipt) entry.device_receipt = deviceReceipt;
    if (changed) delete entry.space_id;
    if (spaceId) entry.space_id = spaceId;
    data.profiles[name] = entry;
    return { name, entry, replacing, previous };
  });
  if (saved.replacing) replaceReceipts(globalFile, saved.name, saved.previous, saved.entry);
  if (!saved.inactive && assistant && authorized) approve(globalFile, assistant, fingerprint(saved.name, saved.entry));
  return saved.name;
}

module.exports = { load, select, hasLegacyProfile, write, approve, approved, replaceReceipts, fingerprint, nextName, update, withJoinLock, withSubmission };
