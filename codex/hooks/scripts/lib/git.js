import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** Run a git subcommand, returning trimmed stdout or null. Never throws. */
export function gitOutput(args, cwd, { timeout = 1000, maxBuffer = 1024 * 1024 } = {}) {
  try {
    const out = execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      // These run before the recall deadline starts, inside the hook's own timeout.
      timeout, maxBuffer,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = out.trim();
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}

export function checkoutEvidence(cwd) {
  try {
    const directory = fs.realpathSync(cwd);
    if (!fs.statSync(directory).isDirectory()) return null;
    fs.accessSync(directory, fs.constants.R_OK | fs.constants.X_OK);
    const probe = args => execFileSync("git", ["-C", directory, ...args], {
      encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    // A cold Git process can miss the deadline. Retry that read once before
    // the preview caches unknown evidence for every session in the directory.
    const git = args => {
      try { return probe(args); }
      catch (error) {
        if (error.code !== "ETIMEDOUT") throw error;
        return probe(args);
      }
    };
    let top;
    try { top = git(["rev-parse", "--show-toplevel"]); }
    catch (error) {
      // A readable non-repository still has a path anchor. A broken or
      // inaccessible checkout is unknown, not evidence of personal scope.
      if (error.status !== 128) return null;
      // A checkout above Git's search ceiling cannot own this directory.
      const ceilings = new Set((process.env.GIT_CEILING_DIRECTORIES ?? "").split(path.delimiter));
      for (let dir = directory; ; dir = path.dirname(dir)) {
        if (dir !== directory && ceilings.has(dir)) break;
        if (fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })) return null;
        if (dir === path.dirname(dir)) break;
      }
      return { directory };
    }
    let remote;
    try { remote = git(["config", "--get", "remote.origin.url"]); }
    catch (error) { if (error.status !== 1) return null; }
    return top ? { directory: top, remote } : null;
  } catch { return null; }
}
