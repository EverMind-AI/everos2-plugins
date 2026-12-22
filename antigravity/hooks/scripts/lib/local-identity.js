import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import store from "./profile-store.cjs";

export function deviceName() {
  return os.hostname().split(".")[0] || "this-machine";
}

export function existingAbsDir(candidate) {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;
  try {
    return fs.statSync(trimmed).isDirectory() ? trimmed : null;
  } catch {
    return null;
  }
}

export function isInsideDir(parentDir, childDir) {
  const parent = existingAbsDir(parentDir);
  const child = existingAbsDir(childDir);
  if (!parent || !child) return false;
  let realParent = parent;
  let realChild = child;
  try {
    realParent = fs.realpathSync(parent);
    realChild = fs.realpathSync(child);
  } catch {
    // Fall back to lexical comparison if realpath fails.
  }
  const rel = path.relative(realParent, realChild);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readGitConfig(key, cwd, env = process.env) {
  const validCwd = existingAbsDir(cwd);
  if (validCwd) {
    try {
      const out = execFileSync("git", ["config", key], {
        cwd: validCwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      }).trim();
      if (out) return out;
    } catch {
      // Fall through to global git config.
    }
  }
  try {
    const out = execFileSync("git", ["config", "--global", key], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function gitUserName(cwd, env = process.env) {
  return readGitConfig("user.name", cwd, env);
}

export function gitUserEmail(cwd, env = process.env) {
  const out = readGitConfig("user.email", cwd, env);
  return out && out.includes("@") && !/\s/.test(out) ? out : null;
}

export function readProfiles(file) {
  const data = store.load(file);
  return { current: data.default, profiles: data.profiles };
}

export const writeClientConfig = store.write;
