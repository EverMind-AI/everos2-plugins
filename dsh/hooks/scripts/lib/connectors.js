// The provider owns authentication. The assistant only handles source IDs
// and run counters. Never relay config blobs, secrets or provider responses.
const fields = {
  github: "repos", gitlab: "projects", confluence: "scope", jira: "projects",
  slack: "channels", gdocs: "folders", gdrive: "folders", feishu: "chats",
  feishu_docs: "folders", linear: "teams", notion: "pages", tanka: "groups", zoom: "users",
};

function summary(row) {
  const { id, name, source, mode, every_minutes, has_credentials, health } = row;
  const keys = source === "confluence" ? ["spaces", "pages", "scope"] : [fields[source]];
  const scope = keys.flatMap(k => Array.isArray(row.config?.[k]) ? row.config[k].map(item =>
    typeof item === "string" ? item : item?.type + ":" + item?.id) : []);
  const runs = (row.runs ?? []).slice(0, 3).map(
    ({ ok, observed, accepted, duplicates, started_at, task_id, skipped }) =>
      ({ ok, observed, accepted, duplicates, started_at, task_id, skipped }));
  return { id, name, source, mode, every_minutes, has_credentials, health, scope, runs };
}

async function progress(root, request, run) {
  const read = suffix => request("GET", "/collab" + root + suffix).catch(() => null);
  const cold = await read("/coldstart");
  const wiki = await read("/wiki-compile/config");
  const next = [];
  if (run?.ok === null) next.push("Sync is running. Check status later.");
  if (run?.ok === false) next.push("Sync failed. Check the source and its authorization in project settings.");
  if (run?.skipped?.registered_elsewhere) next.push("Source already registered by another connector in this space. Use the existing source or choose a different scope. No ownership was changed.");
  if (run?.skipped?.restricted_not_acknowledged) next.push("Review the restricted source in project settings before importing.");
  if (cold?.held) next.push("Publish the project introduction to release waiting extraction.");
  if (cold?.extraction?.failed) next.push("Inspect failed processing in project settings.");
  if (wiki?.memory === "knowledge") next.push("Repository snapshots are excluded from knowledge-only Wiki. Review project memory scope with the project admin.");
  if (wiki?.sources && !wiki.auto && !wiki.active_run) next.push("Wiki updates are manual. Review eligible sources before building.");
  return {
    extraction: cold ? { held: cold.held, sources: cold.sources, ...cold.extraction } : null,
    wiki: wiki ? { scope: wiki.memory, eligible: wiki.sources, pending: wiki.pending, pages: wiki.pages,
      auto: wiki.auto, running: !!wiki.active_run } : null,
    next, note: "Project-wide counts. Receipt, extraction and Wiki publication are separate. Null means unavailable.",
  };
}

export async function connector({ args, projects, request, review, requireProject, stop, steps, web }) {
  const { project_id, connector_id, action } = args;
  const project = projects.find(p => p.id === project_id && !p.archived_at);
  if (!project) stop("Choose an active, accessible project. Check everos_status.");
  requireProject(project.id);
  const root = "/projects/" + encodeURIComponent(project.id);
  const collection = root + "/connectors";
  const target = { project_id, project: project.name };
  const authorize = web
    ? "Open " + web + " in your browser. In this space, select the project, Sources, then the connector to authorize it."
    : "Open this project's connector settings in EverOS to authorize it.";
  const owned = row => {
    if (!row?.id || row.project_id !== project_id || (connector_id && row.id !== connector_id)) stop("Connector and project must match.");
    return row;
  };
  if (action === "list" || action === "create") {
    if (connector_id) stop("Do not supply a connector ID for list/create.");
    const all = (await request("GET", collection)).items.map(owned);
    const kinds = (await request("GET", "/connector-kinds")).items
      .filter(k => Object.hasOwn(fields, k.kind)).map(k => k.kind);
    if (action === "list") return { ...target, kinds, connectors: all.map(summary) };
    const source = args.source;
    if (!kinds.includes(source)) stop("Choose a provider from list.");
    const name = args.name?.trim() || source;
    if (/[\r\n]/.test(name) || name.length > 128) stop("Choose a short source name.");
    const match = all.filter(c => (c.name || c.source) === name);
    if (match.length) {
      if (match.length !== 1 || match[0].source !== source) stop("Choose an unambiguous source name.");
      return { ...target, connector: summary(match[0]), reused: true, authorize };
    }
    const draft = { name, source, mode: "paused", every_minutes: 0 };
    const preview = review({ ...target, ...draft });
    if (preview) return preview;
    return { ...target, connector: summary(owned(await request("POST", collection, draft))), authorize };
  }

  if (!connector_id || !/^[\w-]+$/.test(connector_id)) stop("Choose a connector ID from list.");
  const route = "/connectors/" + connector_id;
  const row = owned(await request("GET", route));
  const current = summary(row);
  if (action === "status") return { ...target, connector: current, authorize, ...await progress(root, request, current.runs[0]) };
  if (action === "check") {
    const check = await request("POST", route + "/check", {});
    return { ...target, ok: check.ok, next: check.ok ? "Browse and select scope." : authorize };
  }
  if (action === "browse") {
    const query = new URLSearchParams();
    if (args.query) query.set("q", args.query);
    if (args.parent) query.set("parent", args.parent);
    const { nodes, more } = await request("GET", route + "/browse?" + query);
    return { ...target, more: more || nodes.length > 40, nodes: nodes.slice(0, 40).map(
      ({ id, name, selectable, expandable }) => ({ id, name, selectable, expandable })) };
  }
  const patch = async body => owned(await request("PATCH", route, body));
  const plan = { ...target, connector_id, name: row.name, source: row.source, mode: row.mode, scope: current.scope };
  if (action === "pause") {
    const preview = review(plan, row.config);
    if (preview) return preview;
    return { ...target, connector: summary(await patch({ mode: "paused" })) };
  }
  if (current.runs.some(r => r.ok === null)) stop("A sync is running. Inspect status before changing the connector.");
  if (action === "select") {
    const field = fields[row.source];
    if (!Object.hasOwn(fields, row.source) || !args.selection?.trim()) stop("Select one ID from browse.");
    if (row.mode !== "paused") stop("Pause before editing scope.");
    const id = args.selection.trim();
    if (row.source === "github" && !/^[\w.-]+\/[\w.-]+$/.test(id)) stop("Choose owner/repository.");
    const scope = row.config?.[field] ?? [];
    let item = id;
    if (row.source === "confluence") {
      const [type, ...parts] = id.split(":");
      if (!["page", "space"].includes(type) || !parts[0]) stop("Choose a Confluence page or space from browse.");
      item = { type, id: type === "space" ? parts[0] : parts.join(":") };
    }
    if (current.scope.includes(typeof item === "string" ? item : item.type + ":" + item.id)) return { ...target, connector: current };
    const preview = review({ ...plan, add: id }, row.config);
    if (preview) return preview;
    return { ...target, connector: summary(await patch({ config: { [field]: [...scope, item] } })) };
  }
  if (action !== "preview" && action !== "sync") stop("Choose a supported action.");
  if (!current.scope.length) stop("Choose an explicit scope before syncing.");
  const mode = action === "preview" ? "observe" : "auto";
  if (row.every_minutes > 0 && row.mode !== mode) stop("Scheduled source. Keep its schedule and change the mode in project settings.");
  const preview = review({ ...plan, new_mode: mode, every_minutes: row.every_minutes,
    last_run: current.runs[0] ?? null,
    effect: mode === "observe" ? "Read externally without importing." : "Import into this project for its members." }, row.config);
  if (preview) return preview;
  if (row.mode !== mode) {
    const updated = await patch({ mode });
    steps.push("mode changed to " + mode);
    if (updated.mode !== mode || JSON.stringify(summary(updated).scope) !== JSON.stringify(current.scope)) stop("Source changed. Check status.");
  }
  const task = await request("POST", route + "/sync", {});
  return { ...target, connector_id, mode, task_id: task.task_id, next: "Check status for run results. The task was submitted, not completed." };
}
