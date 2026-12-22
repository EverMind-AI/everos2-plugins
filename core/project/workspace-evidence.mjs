// Keep a failed probe distinct from a verified absence of project matches.
import { workspaceAnchors, anchorSpelling, safeLabel } from "#everos/history-workspaces";
import { normalizeRemote } from "./anchors.js";

export function inspectDirectory(cwd, projects, includeRoot = false) {
  const anchors = workspaceAnchors(cwd);
  const wanted = new Set((anchors ?? []).map(a => anchorSpelling(a.kind, a.value)));
  const matched = [];
  for (const project of projects) {
    const hits = (project.anchors ?? []).filter(a => wanted.has(anchorSpelling(a.kind, a.value)));
    if (hits.length) {
      matched.push({ id: project.id, name: safeLabel(project.name),
        anchors: hits.map(a => ({ kind: a.kind, value: safeLabel(a.kind === "git_remote" ? normalizeRemote(a.value) : a.value) })) });
    }
  }
  return { workspace: safeLabel(cwd), readable: anchors !== null, matches: matched,
    ...(includeRoot ? { root: anchors?.find(a => a.kind === "path")?.value } : {}) };
}

export function directoryLookup(projects) {
  const inspected = new Map();
  return dir => {
    if (!inspected.has(dir)) inspected.set(dir, inspectDirectory(dir, projects, true));
    return inspected.get(dir);
  };
}
