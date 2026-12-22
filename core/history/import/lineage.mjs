// A compressed conversation can span several files. Newer segments can
// veto replay but only the requested tip owns its message aliases and ID.
export function resolveLineage(tip, lineage, evidence, allowProject) {
  const ancestors = new Set(lineage);
  let personal = false, projectId, engineSessionId, aliases;
  for (const row of evidence) {
    if (!row.uploading || row.privateGap) return { blocked: "upload off or private interval" };
    if (!row.sameConnection) return { blocked: "session belongs to another connection or spans connections" };
    const inChain = ancestors.has(row.id);
    if (!inChain && row.reconciled) return { blocked: "already synced under a newer compression segment" };
    if (row.initialProject !== undefined && row.initialProject !== null &&
        (typeof row.initialProject !== "string" || !row.initialProject.trim())) return { blocked: "unreadable privacy state" };
    if ((row.destination === "project" && !row.project) || (row.initialProject !== undefined && row.project &&
        row.initialProject !== row.project)) return { blocked: "conflicting session destination" };
    const project = row.project ?? row.initialProject;
    if (!allowProject && inChain && project) return { blocked: "project session" };
    if (row.destination === "personal" || (inChain && row.initialProject === null)) personal = true;
    if (inChain && project) {
      if (projectId && projectId !== project) return { blocked: "conflicting session destination" };
      projectId = project;
    }
    if (row.id === tip) {
      if (row.engineId) engineSessionId = row.engineId;
      if (row.aliases) aliases = row.aliases;
    }
  }
  if (personal && projectId) return { blocked: "conflicting session destination" };
  const identity = engineSessionId ? { engineSessionId } : {};
  const project = projectId && { id: projectId, name: projectId };
  const bound = personal ? { destination: "personal", ...identity }
    : project ? { destination: "project", project, boundProject: { ...project }, ...identity }
    : engineSessionId ? identity : null;
  return { bound, aliases: aliases ?? null };
}
