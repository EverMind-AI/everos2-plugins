// This store is also used by Electron. Keep the lock and fingerprints identical
// to everos.common.client_config so a CLI update cannot lose a plugin binding.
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
      /[\x00-\x1f\x7f-\x9f]/.test(name) || ["__proto__", "prototype", "constructor"].includes(name)) {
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
    throw new Error("Conflicting default and current profiles.");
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
  const selected = "default" in d ? d.default : d.current ?? (profiles.default ? "default" : null);
  if (selected !== null) nameOf(selected);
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

function update(file, change) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + ".profiles-lock";
  for (let tries = 0;; tries++) {
    try { fs.mkdirSync(lock, { mode: 0o700 }); break; }
    catch (error) {
      if (error.code !== "EEXIST" || tries >= 100) throw new Error("Client configuration busy. Retry later.");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    const data = load(file);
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
    atomic(file, JSON.stringify(data, null, 2) + "\n");
    return result;
  } finally { fs.rmdirSync(lock); }
}

function fingerprint(name, profile) {
  return digest([name, ...fields.map(k => profile[k] || "")]);
}

function receipt(file, host) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(host)) throw new Error("Invalid assistant.");
  return path.join(file + ".approvals", host);
}

function approved(file, host, target) {
  try { return fs.readFileSync(receipt(file, host), "utf8").trim() === target; }
  catch { return false; }
}

function approve(file, host, target) {
  atomic(receipt(file, host), target + "\n");
}

function nextName(profiles, stem) {
  let name = nameOf(stem);
  for (let n = 2; name in profiles; n++) name = stem.slice(0, 115) + "-" + n;
  return name;
}

// An explicit binding wins over an older per-assistant file. A damaged or
// missing binding is an error, never permission to use a different identity.
function select(file, host, env, independent) {
  const explicit = text(env.EVEROS_PROFILE);
  const pinned = text(env.EVEROS_AUTH__CLIENT_CONFIG);
  const override = explicit || (text(env.EVEROS_KEY) && text(env.EVEROS_URL));
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(host)) throw new Error("Invalid assistant.");
  const global = load(file);
  const bound = global.assistants[host];
  const old = path.join(path.dirname(file), "assistants", host, "client.json");
  const legacy = !override && !pinned && !bound && !independent && fs.existsSync(old);
  const data = legacy ? load(old) : global;
  const source = legacy ? old : file;
  const name = independent ? nextName(data.profiles, host) :
    explicit || (!override && bound) || data.default || "default";
  nameOf(name);
  const entry = !independent && (explicit || bound || data.default) ? data.profiles[name] : undefined;
  if (!entry && !independent && !override && (bound || data.default || legacy)) {
    throw new Error("The selected profile is missing. Repair the binding before connecting.");
  }
  const tag = entry && fingerprint(name, entry);
  const pending = tag && !explicit && !text(env.EVEROS_KEY) && !bound && !legacy &&
    !approved(source, host, tag);
  return { file: source, name, entry: entry || {}, pending: pending ? tag : null,
    snapshot: snapshot(global, host, name, legacy ? data : null), legacy, globalFile: file };
}

function snapshot(data, host, name, prior = null) {
  const bound = data.assistants[host];
  return digest([data.default, bound, data.profiles[name], data.profiles[bound || data.default], prior]);
}

function write(file, { url, key, subject, spaceId, deviceReceipt, profile, env = process.env,
  assistant, independent = false, expected, authorized = false, globalFile = file }) {
  if (!text(url) || !text(key)) throw new Error("Missing profile URL or key.");
  const explicit = text(env.EVEROS_PROFILE);
  const legacy = globalFile !== file;
  const saved = update(globalFile, data => {
    let name = nameOf(profile || explicit || data.default || "default");
    if (expected && snapshot(data, assistant, name, legacy ? load(file) : null) !== expected) {
      throw new Error("The connection changed before saving. Start again.");
    }
    const previous = data.profiles[name];
    const changed = previous && (previous.key !== key || previous.url !== url ||
      (previous.subject && subject && subject !== previous.subject) ||
      (previous.space_id && spaceId && previous.space_id !== spaceId));
    if (legacy || independent || (assistant && changed)) {
      if (!assistant) throw new Error("Missing assistant.");
      name = nextName(data.profiles, previous || legacy ? assistant : name);
      data.assistants[assistant] = name;
    } else if (!data.default || (!explicit && !assistant)) {
      data.default = name;
    }
    const entry = { ...data.profiles[name], url, key, subject: subject ?? null };
    if (changed) delete entry.device_receipt;
    if (deviceReceipt) entry.device_receipt = deviceReceipt;
    if (changed) delete entry.space_id;
    if (spaceId) entry.space_id = spaceId;
    data.profiles[name] = entry;
    return { name, entry };
  });
  if (assistant && authorized) approve(globalFile, assistant, fingerprint(saved.name, saved.entry));
  return saved.name;
}

module.exports = { load, select, write, approve, approved, fingerprint, nextName, update };
