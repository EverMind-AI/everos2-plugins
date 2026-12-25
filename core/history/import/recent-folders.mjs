/** The local receipt holds absolute paths. The assistant gets only short
 * directory labels and per-offer numbers, never a general filesystem index. */
import path from "node:path";
import { discover } from "#everos/history-catalog";
import { adapters } from "#everos/history-inputs";
import { safeLabel } from "#everos/history-workspaces";
import { localFolder } from "#everos/git";
import { includesCredential } from "#everos/credentials";
import { createClient } from "#everos/memory-client";
import { classify } from "../../project/local-links.js";
import { verifyDestination } from "./transfer.mjs";
import { assertCurrent, projectLocationsForReview, reviewSignature } from "./project-scope.mjs";

export async function recentFolders(context, info) {
  const me = await verifyDestination(context.config);
  const { projects, rows, target } = await projectLocationsForReview(
    context,
    me,
    createClient(context.config),
    info.project_id,
    info.scope,
  );
  const { locations, warnings } = await discover(null, Object.keys(adapters), {
    locationsSince: Date.now() - 30 * 86400000,
    sourceRoots: context.sourceRoots,
    excludeSession: { host: context.host, id: context.currentSession },
  });
  const grouped = new Map();
  let unavailable = 0;
  for (const { directory, keys } of locations) {
    const folder = localFolder(directory);
    if (!folder || includesCredential(directory)) {
      unavailable++;
      continue;
    }
    const facts = classify(folder.path, projects, rows, target);
    if (facts.status === "unknown") {
      unavailable++;
      continue;
    }
    if (facts.status === "conflict") continue;
    const dir = facts.local?.path ?? facts.root;
    const root = localFolder(dir);
    if (!root || path.dirname(dir) === dir) {
      unavailable++;
      continue;
    }
    if (!grouped.has(dir)) {
      const match = dir === folder.path ? facts : classify(dir, projects, rows, target);
      if (["unknown", "conflict"].includes(match.status)) continue;
      grouped.set(dir, {
        dir,
        status: match.status,
        git: match.git,
        team_git: match.status === "linked" && !!match.origin && !match.pathFallback,
        signature: reviewSignature(match, root),
        keys: new Set(),
      });
    }
    for (const key of keys) grouped.get(dir).keys.add(key);
  }
  assertCurrent(context);
  if (unavailable) warnings.push("Some recorded locations were unavailable: " + unavailable);
  const order = ["linked", "local_link", "candidate", "unlinked"];
  const sorted = [...grouped.values()].sort(
    (a, b) => Number(b.team_git) - Number(a.team_git) ||
      order.indexOf(a.status) - order.indexOf(b.status) || b.keys.size - a.keys.size,
  );
  const folders = sorted.map(({ dir, signature }) => ({ dir, signature }));
  const candidates = sorted.map(({ dir, status, git, team_git, keys }, index) => ({
    number: index + 1,
    label: safeLabel(path.basename(dir)),
    status,
    git,
    team_git,
    recent_sessions: keys.size,
  }));
  return { folders, summary: { discovery_days: 30, candidates, warnings } };
}

export function selectedFolders(approval, numbers, workspaces) {
  if (
    numbers !== undefined &&
    (!Array.isArray(numbers) ||
      !numbers.length ||
      numbers.some((n) => !Number.isSafeInteger(n) || n < 1 || !approval.folders?.[n - 1]))
  ) {
    throw new Error("Choose directory numbers from this offer.");
  }
  if (
    workspaces !== undefined &&
    (!Array.isArray(workspaces) ||
      !workspaces.length ||
      workspaces.some((d) => typeof d !== "string" || !path.isAbsolute(d) || d.includes("\0")))
  ) {
    throw new Error("Use absolute project working directories.");
  }
  const selected = (numbers ?? []).map((n) => approval.folders[n - 1]);
  const roots = [...selected.map((f) => f.dir), ...(workspaces ?? [])];
  if (!roots.length || new Set(roots).size !== roots.length) throw new Error("Choose distinct locations.");
  return { roots, selected };
}
