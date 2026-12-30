import { createHash } from "node:crypto";
import path from "node:path";
import { checkoutEvidence, discoverRepositories, localFolder, localLinks } from "#everos/git";
import { anchorSpelling, recordingAnchors } from "./anchors.js";

const digest = (text) => createHash("sha256").update(text).digest("hex");

export function linkSnapshot(client, me) {
  if (!client.linkDir || !client.server || !me?.subject?.id) return { rows: [] };
  const owner = digest(JSON.stringify([client.server, me.space_id ?? null, me.subject.id]));
  const rows = localLinks(client.linkDir, owner);
  if (
    !Array.isArray(rows) ||
    rows.some(
      (r) =>
        !r?.project ||
        !r.identity ||
        !path.isAbsolute(r.path) ||
        typeof r.git !== "boolean" ||
        typeof r.children !== "boolean" ||
        (r.origin !== null && !/^[0-9a-f]{64}$/.test(r.origin)),
    )
  )
    throw new Error("Invalid local project links");
  return { owner, rows };
}

export async function projectLocations(client, projects, signal) {
  return Promise.all(
    projects.map(async (project) => {
      const p = Array.isArray(project.anchors) ? project : await client.getProject(project.id, signal);
      if (
        p?.id !== project.id ||
        p.has_more ||
        p.next_cursor ||
        !Array.isArray(p.anchors) ||
        !p.anchors.every(
          (a) => ["path", "git_remote"].includes(a?.kind) && typeof a.value === "string" && a.value.trim(),
        )
      ) {
        throw new Error("Unverified project locations");
      }
      return { ...project, ...p, archived_at: project.archived_at || p.archived_at };
    }),
  );
}

// A checkout (including a worktree or a repo without origin) is a boundary.
// A plain child can inherit only the nearest explicitly selected plain folder.
export function localMatch(rows, root, git, origin) {
  let dir = root;
  while (true) {
    const link = rows.find((r) => r.path === dir);
    if (link) {
      if (dir !== root && (!link.children || link.git)) return null;
      const stale =
        link.git !== git || link.origin !== origin || localFolder(dir)?.identity !== link.identity;
      return { ...link, stale };
    }
    if (git || dir === path.dirname(dir)) return null;
    dir = path.dirname(dir);
  }
}

export function classify(cwd, projects, rows, target) {
  const evidence = checkoutEvidence(cwd);
  const anchors = recordingAnchors(evidence);
  if (!anchors) return { status: "unknown" };
  const git = Object.hasOwn(evidence, "remote");
  const root = evidence.directory;
  const keys = anchors.map((a) => anchorSpelling(a.kind, a.value));
  const hashes = keys.map(digest);
  const origin = keys[0].startsWith("git_remote=") ? hashes[0] : null;
  const team = projects.filter((p) => p.anchors.some((a) => keys.includes(anchorSpelling(a.kind, a.value))));
  const local = localMatch(rows, root, git, origin);
  const project = team[0] ?? (local && projects.find((p) => p.id === local.project));
  const pathFallback = Boolean(
    origin &&
    team.length &&
    !team[0].anchors.some((a) => a.kind === "git_remote" && keys.includes(anchorSpelling(a.kind, a.value))),
  );
  const facts = { root, git, origin, hashes, project, local, pathFallback };
  if (
    team.length > 1 ||
    project?.archived_at ||
    local?.stale ||
    (local && local.project !== project?.id) ||
    (target && project && target.id !== project.id)
  )
    return { ...facts, status: "conflict" };
  const suggested =
    origin && Array.isArray(target?.repository_hints) && target.repository_hints.includes(origin);
  return {
    ...facts,
    status: team.length ? "linked" : local ? "local_link" : suggested ? "candidate" : "unlinked",
  };
}

export async function permittedLocation(client, facts, signal) {
  try {
    const result = await client.recordingCheck(facts.hashes, signal);
    return result?.pause === false && !result.pending_approval;
  } catch {
    return false;
  }
}

function selection(args, stop) {
  if (args.selection === undefined) return ["."];
  let paths;
  try {
    paths = JSON.parse(args.selection);
  } catch {}
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    paths.length > 40 ||
    paths.some((p) => typeof p !== "string" || !p.trim())
  )
    stop("Choose one or more relative directories.");
  return paths;
}

export async function manageLocal({ args, cwd, projects, review, stop }, client, me, signal) {
  const { action, project_id: id } = args;
  const member = projects.find((p) => p.id === id && !p.archived_at);
  if (!member) stop("Choose a current project membership.");
  const folder = localFolder(args.cwd || cwd);
  if (!folder || folder.path === path.dirname(folder.path)) stop("Choose a readable workspace folder.");
  const { owner, rows } = linkSnapshot(client, me);
  if (!owner) stop("Cannot verify the local account.");
  const plan = { project: member.name, project_id: id, folder: folder.path, action };
  const discover = action === "discover_local";
  if (discover) {
    const preview = review({ ...plan, scope: "Directory names and Git metadata only. No files or chats." }, [
      owner,
      folder.identity,
    ]);
    if (preview) return preview;
  }
  const all = await projectLocations(
    client,
    projects.map((p) => (p.id === id ? { ...p, anchors: undefined } : p)),
    signal,
  );
  const target = all.find((p) => p.id === id && !p.archived_at);
  if (!target) stop("Project unavailable.");
  const scan = discover ? discoverRepositories(folder.path) : null;
  const paths = scan?.paths ?? selection(args, stop);
  const unlink = action === "unlink_local";
  const next = [...rows],
    locations = [],
    seen = new Set();
  for (const relative of paths) {
    const dir = localFolder(folder.path, relative);
    if (!dir || seen.has(dir.path)) stop("Choose separate folders inside this workspace. No symbolic links.");
    seen.add(dir.path);
    const facts = classify(dir.path, all, rows, target);
    const status = facts.status;
    if (discover) {
      locations.push({ path: relative, status });
      continue;
    }
    if (unlink) {
      const index = next.findIndex((r) => r.path === dir.path && r.project === id);
      if (index < 0) stop("Choose the exact root of an existing local link.");
      next.splice(index, 1);
    } else {
      if (facts.root !== dir.path || status === "conflict" || status === "unknown") {
        stop(
          "Unverified or conflicting location. Choose the repository root or resolve the existing link first.",
        );
      }
      if (status !== "linked" && !(await permittedLocation(client, facts, signal)))
        stop("Location restricted or unverified. No changes.");
      if (!facts.project)
        next.push({
          ...dir,
          project: id,
          git: facts.git,
          origin: facts.origin,
          children: !facts.git && args.descendants !== "exact",
        });
    }
    locations.push({
      path: relative,
      status,
      identity: dir.identity,
      origin: facts.origin,
      git: facts.git,
      scope: unlink
        ? "remove local link"
        : facts.project
          ? "unchanged"
          : facts.git
            ? "checkout"
            : args.descendants === "exact"
              ? "this folder only"
              : "ordinary subfolders included, nested repositories excluded",
    });
  }
  if (discover) return { repositories: locations, truncated: scan.truncated, changed: false };
  const publicRows = locations.map(({ path, status, scope }) => ({ path, status, scope }));
  if (!unlink && next.length === rows.length) return { status: "already_linked", locations: publicRows };
  const preview = review(
    {
      ...plan,
      locations: publicRows,
      effect: "This account and device only. New chats follow project settings. No history import.",
    },
    [owner, folder.identity, rows, locations],
  );
  if (preview) return preview;
  // A batch can span several network checks. Verify all roots once more
  // immediately before the atomic write, including the first one selected.
  for (const item of locations) {
    const dir = localFolder(folder.path, item.path);
    if (dir?.identity !== item.identity) stop("Folder changed. Review again.");
    if (!unlink) {
      const facts = classify(dir.path, all, rows, target);
      if (
        facts.root !== dir.path ||
        facts.status !== item.status ||
        facts.origin !== item.origin ||
        facts.git !== item.git
      )
        stop("Repository changed. Review again.");
    }
  }
  if (signal.aborted || !localLinks(client.linkDir, owner, { before: rows, after: next }))
    stop("Local links changed. Review again.");
  // A local unlink can reveal an inherited link, a team anchor or a suggestion.
  const committed = publicRows.map(row => ({
    ...row,
    status: classify(path.resolve(folder.path, row.path), all, next, target).status,
  }));
  return { status: unlink ? "unlinked" : "linked", locations: committed, existing_chats: "unchanged" };
}
