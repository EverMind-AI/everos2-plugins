import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** Run a git subcommand, returning trimmed stdout or null. Never throws. */
export function gitOutput(args, cwd, { timeout = 1000, maxBuffer = 1024 * 1024 } = {}) {
  try {
    const out = execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      // These run before the recall deadline starts, inside the hook's own timeout.
      timeout,
      maxBuffer,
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
    const probe = (args) =>
      execFileSync("git", ["-C", directory, ...args], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    // A cold Git process can miss the deadline. Retry that read once before
    // the preview caches unknown evidence for every session in the directory.
    const git = (args) => {
      try {
        return probe(args);
      } catch (error) {
        if (error.code !== "ETIMEDOUT") throw error;
        return probe(args);
      }
    };
    let top;
    try {
      top = git(["rev-parse", "--show-toplevel"]);
    } catch (error) {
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
    try {
      remote = git(["config", "--get", "remote.origin.url"]);
    } catch (error) {
      if (error.status !== 1) return null;
    }
    return top ? { directory: top, remote } : null;
  } catch {
    return null;
  }
}

// Local to one OS user. A compare-and-swap prevents two assistants from
// applying incompatible previews or partially writing a multi-folder choice.
export function localLinks(dir, owner, update) {
  if (!dir || !/^[a-f0-9]{64}$/.test(owner)) return null;
  const file = path.join(dir, owner + ".json");
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
  };
  if (!update) return read();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = file + ".lock";
  fs.mkdirSync(lock, { mode: 0o700 });
  try {
    if (JSON.stringify(read()) !== JSON.stringify(update.before)) return false;
    const tmp = path.join(lock, "next");
    fs.writeFileSync(tmp, JSON.stringify(update.after), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

export function localFolder(root, relative = ".") {
  if (!path.isAbsolute(root) || path.isAbsolute(relative) || relative.split(/[\\/]/).includes(".."))
    return null;
  try {
    const base = fs.realpathSync(root);
    const target = path.resolve(base, relative);
    if (fs.realpathSync(target) !== target || path.relative(base, target).startsWith("..")) return null;
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) return null;
    return { path: target, identity: String(stat.dev) + ":" + String(stat.ino) };
  } catch {
    return null;
  }
}

// Enumerate directory names only, after the person approves this root.
export function discoverRepositories(root) {
  const paths = [],
    queue = [[".", 0]];
  const omit = new Set([
    "node_modules",
    "dist",
    "build",
    "target",
    "vendor",
    "venv",
    "__pycache__",
    "coverage",
    "out",
  ]);
  let truncated = false;
  for (let i = 0; i < queue.length; i++) {
    const [relative, depth] = queue[i];
    const dir = localFolder(root, relative);
    if (!dir) {
      truncated = true;
      continue;
    }
    try {
      if (fs.lstatSync(path.join(dir.path, ".git"), { throwIfNoEntry: false })) {
        paths.push(relative);
        if (paths.length >= 40) {
          truncated = true;
          break;
        }
      }
      const stream = fs.opendirSync(dir.path);
      try {
        let entry;
        while ((entry = stream.readSync())) {
          if (!entry.isDirectory() || entry.name.startsWith(".") || omit.has(entry.name)) continue;
          if (depth >= 5 || queue.length >= 500) {
            truncated = true;
            break;
          }
          queue.push([path.join(relative, entry.name), depth + 1]);
        }
      } finally {
        stream.closeSync();
      }
    } catch {
      truncated = true;
    }
  }
  return { paths: paths.sort(), truncated };
}
