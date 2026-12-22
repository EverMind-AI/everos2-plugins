// The original host owns private application proofs and presentation receipts.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { AGENT_NAME } from "../ports/constants.js";
import { normalizeUrl, readJsonObject } from "./config.js";

// The existing private marker is also read by older installed clients.
export function pairingPath(config) {
  const suffix = createHash("sha256").update(config.profile).digest("hex").slice(0, 12);
  return config.clientConfig + "." + AGENT_NAME + "." + suffix + ".pair";
}
export const readPairing = file => readJsonObject(file);
export const removePairing = file => fs.rmSync(file, { force: true });

const fileFor = cfg => (cfg.globalFile ?? cfg.clientConfig) + "." + AGENT_NAME + ".applications";

export function savePrivate(file, state) {
  fs.mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
  const tmp = file + "." + randomBytes(8).toString("hex");
  try {
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function records(cfg) {
  const file = fileFor(cfg);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077))) throw Error();
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(data) || data.some(r => {
      if (r?.completed) return !/^[a-f0-9]{64}$/.test(r.completed) ||
        typeof r.introduced !== "boolean" || Object.keys(r).length !== 2;
      return !/^[a-f0-9]{64}$/.test(r?.context) || r.server !== normalizeUrl(r.server) ||
        !r.server || !r.baseline || !r.revision;
    })) throw Error();
    return data;
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw new Error("Could not verify saved application progress.");
  }
}

export function discardApplications(cfg) {
  fs.rmSync(fileFor(cfg), { force: true });
}

export function saveRecords(cfg, rows) {
  if (rows.length) savePrivate(fileFor(cfg), rows);
  else discardApplications(cfg);
}
