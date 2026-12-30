import { writable as canWrite } from "../../connection/connection-policy.js";
/** An invitation limits review to one verified destination, including after retries. */
import { createHash } from "node:crypto";
import path from "node:path";
import { localFolder } from "#everos/git";
import { within } from "#everos/history-catalog";
import { classify, linkSnapshot, permittedLocation } from "../../project/local-links.js";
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
    description: "For context and offer only. Pass the Memory Space ID from the request or verified welcome when present.",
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

export async function projectLocationsForReview(context, me, client, project, scope) {
  validateScope(project, scope);
  assertCurrent(context);
  assertWritable(me, project);
  const target = await loadProject(client, project);
  if (projectScope(context, me, target) !== scope) {
    throw new Error("The verified project or identity changed. Check the project again.");
  }
  // Consider competing anchors even though only the invited project can
  // receive data. Filtering the project list first can mask mixed work.
  const projects = await Promise.all(me.projects.filter(p => p.archived_at == null)
    .map(p => p.id === project ? target : loadProject(client, p.id)));
  const { rows } = linkSnapshot({server:context.config.url,linkDir:context.config.linkDir},me);
  return { projects,target,rows };
}

const digest = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");

export function reviewSignature(facts, folder) {
  return digest([folder.path, folder.identity, facts.git, facts.origin, facts.status,
    facts.project?.id, facts.local ?? null, facts.pathFallback]);
}

function selectableFolder(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir) || /[\p{Cc}\p{Cf}]/u.test(dir) || includesCredential(dir))
    return null;
  const folder = localFolder(dir);
  return folder && folder.path !== path.dirname(folder.path) ? folder : null;
}

// Keep the user's explicit choice separate from the live folder links.
// A same-project link may be added while a confirmed upload is in flight.
export async function importDirectory(dir, client, projects, rows, target) {
  const folder = selectableFolder(dir);
  if (!folder) throw new Error("Choose a readable workspace folder.");
  const facts = classify(folder.path, projects, rows, target);
  if (["unknown", "conflict"].includes(facts.status) || !await permittedLocation(client, facts, deadline(10000)))
    throw new Error("This workspace folder is restricted, conflicting or unavailable.");
  return {
    folder,
    checkout: facts.git ? facts.root : null,
    // An inner Git directory can narrow an import but cannot bind its parent.
    canLink: !facts.project && facts.root === folder.path,
  };
}

export function importChild(selection, dir) {
  if (!within(selection.folder.path, dir)) return null;
  const child = selectableFolder(dir);
  if (!child || !within(selection.folder.path, child.path)) return null;
  return child;
}

// The single-directory API retains its historical Git-only guarantee. The
// multi-root API requires a separate private review of the exact folders.
export async function projectWorkspace(context, me, client, project, scope, workspace, expected) {
  const { projects,target,rows } = await projectLocationsForReview(context,me,client,project,scope);
  const inspect = directoryLookup(projects);
  if (!Array.isArray(workspace)) {
    const lookup = dir => {
      const evidence = inspect(dir);
      if (!rows.length || !evidence.readable) return evidence;
      const facts = classify(dir,projects,rows,target);
      return facts.status==="linked" ? evidence : {...evidence,matches:[]};
    };
    if (!matchesProject(lookup(workspace), project)) {
      throw new Error("Cannot verify this directory against the project's Git remote. Choose the project checkout or skip.");
    }
    assertCurrent(context);
    return { projects: [target], lookup };
  }
  if (!workspace.length || new Set(workspace).size !== workspace.length) throw new Error("Select distinct project directories.");
  const roots = [];
  for (const dir of workspace) {
    const folder = selectableFolder(dir);
    const facts = classify(dir,projects,rows,target);
    if (!folder || folder.path!==dir || facts.root!==dir || ["unknown","conflict"].includes(facts.status)) {
      throw new Error("Choose readable repository roots or plain folders without conflicting assignments.");
    }
    const manual = !matchesProject(inspect(dir),project);
    roots.push({dir,manual,git:facts.git,status:facts.status,signature:reviewSignature(facts,folder)});
  }
  const revision = digest(roots);
  if (expected!==undefined && revision!==expected) throw new Error("The selected folders or their links changed. Review again.");
  const ordered = [...roots].sort((a,b)=>b.dir.length-a.dir.length);
  const cache = new Map();
  const lookup = dir => {
    if (cache.has(dir)) return cache.get(dir);
    const evidence = inspect(dir);
    const selected = ordered.find(r=>within(r.dir,dir));
    const reject = {...evidence,matches:[]};
    if (!selected || !evidence.readable) return reject;
    const facts = classify(dir,projects,rows,target);
    // Do not inherit a parent selection across any unselected checkout, even
    // another clone of the very same remote. Validate ordinary children too.
    if (["unknown","conflict"].includes(facts.status) ||
        (facts.git && facts.root!==selected.dir) || (selected.git && !facts.git) ||
        (!selected.manual && !matchesProject(evidence,project))) return reject;
    const result = {...evidence, selectedRoot:selected.dir, manual:selected.manual,
      matches:selected.manual ? [{id:project,name:projectLabel(target),anchors:[]}] : evidence.matches};
    cache.set(dir,result);
    return result;
  };
  // Never use the restriction check to grant membership. It can only veto a
  // local choice, including a child directory with a revoked path anchor.
  const checked = new Set();
  const checkDirectories = async dirs => {
    for (const dir of dirs) {
      const item=lookup(dir);
      if (!inReview(item,project)) throw new Error("A working directory is outside the selected project.");
      if (!item.manual || checked.has(item.root)) continue;
      const facts=classify(dir,projects,rows,target);
      if (!facts.hashes || !await permittedLocation(client,facts,deadline(5000))) {
        throw new Error("A location is restricted or could not be verified.");
      }
      checked.add(item.root);
    }
    assertCurrent(context);
  };
  assertCurrent(context);
  return {projects:[target],lookup,roots,revision,checkDirectories};
}

export function inReview(evidence, project) {
  return matchesProject(evidence,project) || (evidence.manual===true && evidence.selectedRoot &&
    evidence.readable && evidence.matches.length===1 && evidence.matches[0].id===project);
}

export function belongsToProject(item, state, project, lookup) {
  if (state.destination === "personal" || state.project === null || state.personalConfirmed ||
      (state.destination === "project" && !state.boundProject?.id) ||
      (Object.hasOwn(state, "initialProject") && state.initialProject !== project) ||
      (state.boundProject && state.boundProject.id !== project) ||
      (state.project && state.project.id !== project)) return false;
  const dirs=[item.cwd,...(item.workspaces ?? []),...(item.review_dirs ?? [])];
  const evidence=dirs.map(lookup);
  if (!evidence.every(e=>inReview(e,project))) return false;
  if (item.review_dirs && item.prescreen) {
    if (evidence.some(e=>e.manual)!==(item.prescreen.reason==="manual_root")) return false;
    if (digest(evidence.map(e=>[e.root,e.selectedRoot,e.manual]))!==item.location_digest) return false;
  }
  return true;
}

export function locationDigest(item, lookup) {
  return digest([item.cwd,...(item.workspaces ?? []),...item.review_dirs].map(dir=>{
    const e=lookup(dir);
    return [e.root,e.selectedRoot,e.manual];
  }));
}

export function manualReceipt(preview,item) {
  return digest([preview.id,preview.owner,preview.invitation,item.source_key,item.stamp,item.message_hashes,item.location_digest]);
}

export function checkSelection(preview, item, project, proposing=false) {
  if (!preview.invitation) return;
  const manual=item.prescreen?.reason==="manual_root" && preview.invitation.revision && item.review_dirs?.length &&
    (proposing || item.manual_receipt===manualReceipt(preview,item));
  if (project !== preview.invitation.project || project !== item.project_id ||
      item.destination !== "project" || item.fixed || (!manual && item.prescreen?.reason !== "git_remote") ||
      !item.prescreen.model_eligible || !item.reviewed) {
    throw new Error("Select only reviewed sessions for the invited project.");
  }
}
