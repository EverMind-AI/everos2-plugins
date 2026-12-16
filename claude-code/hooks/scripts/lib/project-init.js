import path from "node:path";
import { resolveAnchors } from "./anchors.js";

// Only send the canonical origin when present. A path is machine-specific
// and may reveal a username, so show it in the plan before sending it.
function location(cwd) {
  if (!cwd || !path.isAbsolute(cwd)) return null;
  const candidates = resolveAnchors(cwd);
  const first = candidates[0];
  if (!first || /[?#@\r\n]/.test(first)) return null;
  const [kind, ...value] = first.split("=");
  if (value.join("=") === path.parse(cwd).root) return null;
  return { kind, value: value.join("=") };
}

export async function initProject({ args, cwd, projects, request, review, requireProject, stop, steps }) {
  const anchor = location(cwd);
  if (!anchor) stop("Open the repository in the assistant, or pass the absolute working directory. Check the origin for embedded credentials or query parameters.");
  if (args.cwd && path.resolve(args.cwd) !== cwd) stop("Workspace not available. Reopen the working directory.");
  const name = args.name?.trim() || path.basename(anchor.value);
  if (!name || name.length > 128 || /[\r\n]/.test(name)) stop("Specify a short project name.");
  const matches = [];
  const named = [];
  for (const p of projects) {
    if (p.archived_at) continue;
    const detail = await request("GET", "/projects/" + encodeURIComponent(p.id));
    if (detail.id !== p.id) stop("Project changed. Check the connection.");
    if (detail.anchors?.some(a => a.kind === anchor.kind && a.value === anchor.value)) matches.push(p);
    if (p.name === name) named.push(p);
  }
  if (matches.length > 1 || (!matches.length && named.length > 1)) stop("More than one project matches. Resolve duplicate names or anchors first.");
  const existing = matches[0] ?? named[0];
  if (matches.length && args.name && existing.name !== name) stop("This repository already belongs to a different project. Run without a name to inspect it.");
  requireProject(existing?.id);
  const plan = {
    project: existing?.name ?? name, project_id: existing?.id ?? null,
    create: !existing, anchor, attach: !matches.length,
    enable: ["project tools", "group chats", "agent memory"],
  };
  const preview = review(plan);
  if (preview) return preview;

  let id = existing?.id;
  if (!id) {
    const made = await request("POST", "/projects", { name });
    if (!made?.id || !made.created) stop("Project name already in use. Review the project again.");
    id = made.id;
    steps.push("created project");
  }
  const root = "/projects/" + encodeURIComponent(id);
  if (!matches.length) {
    await request("POST", root + "/anchors", anchor);
    steps.push("attached location");
  }
  const bound = await request("GET", root);
  if (bound.id !== id || !bound.anchors?.some(a => a.kind === anchor.kind && a.value === anchor.value)) {
    stop("Location could not be verified. Check project permissions.");
  }
  const features = {
    readers: { read_group_chats: true, read_agent_memory: true },
    mcp: { on: true },
  };
  for (const [feature, desired] of Object.entries(features)) {
    const route = "/collab" + root + "/" + feature;
    const enabled = state => Object.keys(desired).every(k => state?.[k] === desired[k]);
    if (!enabled(await request("GET", route))) {
      await request("PUT", route, desired);
      steps.push("enabled " + feature);
      if (!enabled(await request("GET", route))) stop("Settings were not saved. Check the project.");
    }
  }
  return { project_id: id, project: bound.name, anchor, verified: true, enabled: plan.enable, changes: steps,
    next: "New sessions opened here match this project. Existing sessions retain their destination. No repository content was imported." };
}
