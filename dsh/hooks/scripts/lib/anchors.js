import { execFileSync } from "node:child_process";

/** Run a git subcommand, returning trimmed stdout or null. Never throws. */
function defaultGitRunner(args, cwd) {
  try {
    const out = execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      // These run before the recall deadline starts, inside the hook's own timeout.
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = out.trim();
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}

/**
 * A git remote as the engine's `git_remote` anchors are written:
 * `host/path`, no scheme, no user or password, no port, no `.git`.
 *
 *   git@gitlab.com:org/sub/repo.git        ┐
 *   https://gitlab.com/org/sub/repo.git    ├─▶ gitlab.com/org/sub/repo
 *   ssh://git@gitlab.com:22/org/sub/repo   ┘
 *
 * The engine normalises anchors the same way (`normalize_anchor` in
 * src/everos/domain/projects.py) before it matches them, so matching does not
 * depend on this. What does: the raw remote never leaves the machine, so the
 * credentials an https remote can carry (`https://user:token@host/...`) are
 * dropped here, before the anchor is sent, logged or stored. The host is
 * case-folded; the path keeps its case.
 */
export function normalizeRemote(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  s = s.replace(/\/+$/, "").replace(/\.git$/, "");
  let host;
  let rest;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(s);
  if (scheme) {
    if (scheme[1].toLowerCase() === "file") return scheme[2] || null;
    const afterUser = scheme[2].replace(/^[^/@]*@/, "");
    const slash = afterUser.indexOf("/");
    host = slash === -1 ? afterUser : afterUser.slice(0, slash);
    rest = slash === -1 ? "" : afterUser.slice(slash + 1);
    host = host.replace(/:\d*$/, "");
  } else {
    const scp = /^(?:[^/@:]+@)?([^/:]+):(?!\/\/)(.*)$/.exec(s);
    if (!scp) return s; // a local path remote: the path is the identity
    host = scp[1];
    rest = scp[2];
  }
  rest = rest.replace(/^\/+/, "");
  if (!host) return null;
  return rest ? `${host.toLowerCase()}/${rest}` : host.toLowerCase();
}

/**
 * The anchors a session opened from `cwd` names, most specific first: the
 * origin remote (shared by every clone and worktree of the repository), then
 * the checkout's own path. The engine puts the session in the one project of
 * the caller's that holds a matching anchor.
 */
export function resolveAnchors(cwd, gitRunner = defaultGitRunner) {
  const anchors = [];
  const remote = normalizeRemote(gitRunner(["config", "--get", "remote.origin.url"], cwd));
  if (remote) anchors.push(`git_remote=${remote}`);
  const where = gitRunner(["rev-parse", "--show-toplevel"], cwd) ?? cwd;
  if (where) anchors.push(`path=${where}`);
  return anchors;
}
