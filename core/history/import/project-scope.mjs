import { writable as canWrite } from "../../connection/connection-policy.js";
/** An invitation limits review to one verified destination, including after retries. */
import { createHash } from "node:crypto";
import { normalizeRemote } from "../../project/anchors.js";
import { includesCredential } from "#everos/credentials";
import { createClient, deadline } from "#everos/memory-client";
import { historyOwner } from "../history-owner.js";
import { verifyDestination } from "./transfer.mjs";
import { directoryLookup } from "../../project/workspace-evidence.mjs";
import { safeLabel } from "#everos/history-workspaces";

const spaceId = /^[A-Za-z0-9_-]{1,128}$/;
export const offerScopeFields = {
  space_id: {
    type: "string", pattern: spaceId.source,
    description: "For offer only. Pass the Memory Space ID from the request or verified welcome when present.",
  },
};

export function validateProject(project) {
  if (typeof project !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(project)) {
    throw new Error("A valid project ID is required.");
  }
}

export function validateScope(project, scope) {
  validateProject(project);
  if (typeof scope !== "string" || !/^[0-9a-f]{64}$/.test(scope)) {
    throw new Error("The project scope is missing or invalid. Check the project again.");
  }
}

function assertWritable(me, id) {
  const member = me.projects?.find(p => p.id === id);
  if (!canWrite(member)) {
    throw new Error("This project requires active write access. Check your membership.");
  }
}

export function assertCurrent(context) {
  if (context.config.isCurrent?.() === false) {
    throw new Error("The assistant's identity or destination changed. Check the project again.");
  }
}

export function projectLabel(data) {
  return includesCredential(data.name) ? "Project" : safeLabel(data.name) || "Project";
}

// A change detector for the assistant, destination and repository set. This
// never grants access, proves consent or replaces a fresh membership check.
function projectScope(context, me, project) {
  const anchors = (project.anchors ?? []).map(a => JSON.stringify([a.kind, a.value])).sort();
  return createHash("sha256").update(JSON.stringify([
    context.host, historyOwner(context.config.url, me), project.id, projectLabel(project), anchors,
  ])).digest("hex");
}

async function loadProject(client, id) {
  const data = await client.getProject(id, deadline(10000));
  if (data?.id !== id || data.archived_at != null || !Array.isArray(data.anchors)) {
    throw new Error("Cannot verify this project's repository anchors.");
  }
  return data;
}

export async function projectInfo(context, project, expectedSpace) {
  validateProject(project);
  assertCurrent(context);
  const me = await verifyDestination(context.config);
  // The client reads the authoritative space from the authenticated response
  // header. Compare it to the request, even when two spaces reuse a project ID.
  if (expectedSpace !== undefined || me.space_id || context.config.spaceId) {
    if (typeof expectedSpace !== "string" || !spaceId.test(expectedSpace) ||
        !context.config.subject || me.space_id !== expectedSpace) {
      throw new Error("Cannot verify the requested Memory Space and account. Check the connection before scanning.");
    }
  }
  assertWritable(me, project);
  const data = await loadProject(createClient(context.config), project);
  // Return only normalized repository hints. Never hand a remote URL,
  // credentials or a server-supplied filesystem path to the assistant.
  const repositories = new Set();
  for (const anchor of data.anchors) {
    if (anchor.kind !== "git_remote" || typeof anchor.value !== "string") continue;
    const hint = normalizeRemote(anchor.value);
    if (hint && /^[\w.-]+\/[\w./-]+$/.test(hint) && !hint.split("/").some(x => !x || x === "." || x === "..") &&
        !includesCredential(hint) && safeLabel(hint) === hint) repositories.add(hint);
  }
  assertCurrent(context);
  return { project_id: project, name: projectLabel(data),
    ...(expectedSpace ? { space_verified: true, write_verified: true } : {}),
    scope: projectScope(context, me, data), repositories: [...repositories],
    has_git_remote: data.anchors.some(a => a.kind === "git_remote") };
}

export function matchesProject(evidence, id) {
  return evidence.readable && evidence.matches.length === 1 && evidence.matches[0].id === id &&
    evidence.matches[0].anchors.some(a => a.kind === "git_remote");
}

export async function projectWorkspace(context, me, client, project, scope, workspace) {
  validateScope(project, scope);
  assertCurrent(context);
  assertWritable(me, project);
  const target = await loadProject(client, project);
  if (projectScope(context, me, target) !== scope) {
    throw new Error("The verified project or identity changed. Check the project again.");
  }
  // Consider competing anchors even though only the invited project can
  // receive data. Filtering the project list first can mask mixed work.
  const projects = await Promise.all(me.projects.filter(p => p.access !== "viewer" && p.archived_at == null)
    .map(p => p.id === project ? target : loadProject(client, p.id)));
  const lookup = directoryLookup(projects);
  if (!matchesProject(lookup(workspace), project)) {
    throw new Error("Cannot verify this directory against the project's Git remote. Choose the project checkout or skip.");
  }
  assertCurrent(context);
  return { projects: [target], lookup };
}

export function belongsToProject(item, state, project, lookup) {
  if (state.destination === "personal" || state.project === null || state.personalConfirmed ||
      (state.destination === "project" && !state.boundProject?.id) ||
      (Object.hasOwn(state, "initialProject") && state.initialProject !== project) ||
      (state.boundProject && state.boundProject.id !== project) ||
      (state.project && state.project.id !== project)) return false;
  return [item.cwd, ...(item.workspaces ?? [])].every(dir => matchesProject(lookup(dir), project));
}

export function checkSelection(preview, item, project) {
  if (!preview.invitation) return;
  if (project !== preview.invitation.project || project !== item.project_id ||
      item.destination !== "project" || item.fixed || item.prescreen?.reason !== "git_remote" ||
      !item.prescreen.model_eligible || !item.reviewed) {
    throw new Error("Select only reviewed sessions for the invited project.");
  }
}
