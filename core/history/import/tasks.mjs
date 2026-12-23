import { readControl, writeControl } from "#everos/history-fields";
import { serviceFailure } from "#everos/errors";
/** Local manifests retain recovery facts; server batches own cross-device progress. */
import { atomicJson, readJson, manifestPath, localTasks, previousCheckpoint,
  importDeviceId, hasCheckpoint, importLocation, directoryForImport } from "#everos/history-store";
export { atomicJson, readJson, manifestPath, localTasks };
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { directoryLookup, inspectDirectory } from "../../project/workspace-evidence.mjs";
import { safeLabel } from "#everos/history-workspaces";
import { assertCurrent, belongsToProject, checkSelection, matchesProject, projectLabel, projectWorkspace, validateScope } from "./project-scope.mjs";
import { includesCredential, isSetupMessage } from "#everos/credentials";
import { askPerson, importQuestion } from "#everos/history-choice";
import { adapters, pluginHosts } from "#everos/history-inputs";
import { agentEvidence, agentOmission, agentPacket } from "./agent-review.mjs";
import { prescreen } from "./prescreen.mjs";
import { discover, hosts, stamp } from "#everos/history-catalog";
import { localState, readSnapshot, verifyDestination } from "./transfer.mjs";
import { onboarding } from "../../connection/connect.js";
import { loadConfig } from "#everos/configuration";
import { createClient, deadline } from "#everos/memory-client";
import { connectionKey, sessionIdFor } from "#everos/session-store";
import { syncCompactionPolicy } from "../../memory/compaction.js";
import { ensureMessageId } from "../sync-history.js";
import { parseHistoryCommand as parseCommand } from "../../tools/command-input.js";
import { historyOwner } from "../history-owner.js";

export const hash = value => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
export { inspectDirectory, safeLabel };


export function taskContext(host, env = process.env) {
  if (!pluginHosts.includes(host)) throw new Error("Unknown initiating plugin host.");
  if (!Object.hasOwn(adapters, host)) throw new Error("History import is unavailable for this assistant.");
  const config = loadConfig(env, { assistant: host });
  if (!config.url || !config.key) throw new Error(onboarding(config, env));
  const fingerprint = hash(connectionKey(config));
  const { dir, sourceRoots } = importLocation(config.dataDir, fingerprint, env, hosts);
  const currentSession = adapters[host].currentSession?.(env);
  return { host, config, dir, fingerprint, sourceRoots, currentSession };
}

export async function destination(client, item, state, me, projects, lookup = cwd => inspectDirectory(cwd, projects)) {
  const sessionId = state.engineSessionId ?? sessionIdFor(item.id);
  let existing;
  try { existing = await client.getSession(sessionId, deadline(10000)); }
  catch (error) { if (serviceFailure(error) !== "missing") throw error; }
  const named = projectId => ({ destination: projectId ? "project" : "personal", project_id: projectId ?? null });
  const locked = state.destination === "personal" ? null
    : state.destination === "project" ? (state.boundProject?.id ?? state.project?.id)
      : state.initialProject !== undefined ? state.initialProject
      : state.project === null ? null : state.project?.id;
  if (existing) {
    if (existing.project_id === undefined || (locked !== undefined && locked !== existing.project_id)) {
      throw new Error("The existing session destination conflicts with local state.");
    }
    return { ...named(existing.project_id), session_id: sessionId, engineLastSeq: existing.last_seq, reason: "existing_session", fixed: true };
  }
  if (locked !== undefined) return { ...named(locked), session_id: sessionId, engineLastSeq: 0, reason: "explicit_binding", fixed: true };
  const roots = [...new Set(item.workspaces ?? [item.cwd])];
  const matches = new Map();
  const evidence = [];
  for (const cwd of roots) {
    const { root: _root, ...inspected } = lookup(cwd);
    for (const match of inspected.matches) matches.set(match.id, match.name);
    evidence.push(inspected);
  }
  const candidates = [...matches].map(([id, name]) => ({ id, name: safeLabel(name) }));
  const unknown = !roots.length || evidence.some(e => !e.readable);
  const ambiguous = candidates.length > 1 || (candidates.length === 1 && evidence.some(e => !e.matches.length));
  return {
    ...(unknown || ambiguous ? { destination: "pending", project_id: null } : named(candidates[0]?.id)),
    session_id: sessionId, engineLastSeq: 0, candidates, evidence,
    reason: unknown ? "unreadable_workspace" : ambiguous ? "ambiguous_workspace" : candidates.length ? "workspace_anchor" : "no_project_match",
    fixed: false,
  };
}

export function snapshotMessages(item, scan, state, config, engineLastSeq, engineSessionId, aliases) {
  const tagged = adapters[item.host].transcript.scanToTaggedMessages(scan, {
    userId: config.subject ?? "user", agentId: item.host, prompts: state.prompts,
    engineSessionId: engineSessionId ?? state.engineSessionId ?? sessionIdFor(item.id),
    ...writeControl({ aliases }),
    includeCompactions: "all", emptyCompactionSummary: false,
  }).filter(t => t.message.role !== "user" || parseCommand(t.message.content) === null);
  const allowed = syncCompactionPolicy(scan, state, { engineLastSeq, transcriptPath: item.file });
  return tagged.filter(t => !t.compactionId || allowed.has(t.compactionId)).map(t => ensureMessageId(t.message));
}

export function checkSnapshot(context, item) {
  const local = localState(item, context.config, { allowProject: true, sourceRoots: context.sourceRoots });
  if (local.blocked || (local.state.privacyGen ?? 0) !== item.privacyGen ||
      readControl(local).controlStamp !== readControl(item).controlStamp || stamp(item) !== item.stamp) {
    throw new Error("Session changed; preview again.");
  }
  return local;
}

export async function preview(context, workspacePath, days, { agentReview = false, approved, project, scope, claimReview, source } = {}) {
  if (source !== undefined && (typeof source !== "string" || !Object.hasOwn(adapters, source))) {
    throw new Error("Unknown history source.");
  }
  const invited = project !== undefined || scope !== undefined;
  if (invited) {
    validateScope(project, scope);
    if (!agentReview) throw new Error("Use agent-preview for an invited project.");
    if (typeof workspacePath !== "string" || !path.isAbsolute(workspacePath) || workspacePath.includes("\0")) {
      throw new Error("An absolute project workspace is required.");
    }
  }
  if (typeof agentReview !== "boolean" || (agentReview && approved !== true)) {
    throw new Error("Explicit approval is required for the current agent to see short session excerpts.");
  }
  const evidence = new Map();
  if (!Number.isInteger(days) || days < 1 || days > 7) throw new Error("Choose a whole number from 1 to 7 days.");
  const workspace = directoryForImport(workspacePath);
  const client = createClient(context.config);
  const me = await verifyDestination(context.config);
  // Capability is checked before any registration or upload. Do not silently
  // fall back to the old personal-only foreground importer on an older engine.
  try { await client.listImports(deadline(10000)); }
  catch (error) { if (serviceFailure(error) === "missing") throw new Error("This engine needs an upgrade for history import tasks."); throw error; }
  const checked = invited ? await projectWorkspace(context, me, client, project, scope, workspace) : null;
  if (invited) claimReview?.();
  const projects = checked?.projects ?? await Promise.all((me.projects ?? []).filter(p => p.access !== "viewer")
    .map(p => client.getProject(p.id, deadline(10000))));
  const scanned = Date.now();
  const found = await discover(workspace, source === undefined ? Object.keys(adapters) : [source], { recent: true, sourceRoots: context.sourceRoots, agentReview });
  const lookup = checked?.lookup ?? directoryLookup(projects);
  const entries = [];
  let unverified = false;
  for (const item of found.items.filter(i => i.time_unknown || (i.time >= scanned - days * 86400000 && i.time <= scanned))) {
    const entry = { ...item, source_key: hash(item.key), source_session_id: item.id };
    delete entry.snippet;
    try {
      if (item.time_unknown) throw new Error("Session activity time is missing or invalid; inspect this source before importing.");
      const local = localState(item, context.config, { allowProject: true, sourceRoots: context.sourceRoots });
      if (local.blocked) throw new Error(local.blocked);
      if (scanned - item.mtime < 10000) throw new Error("Session is active; retry after it becomes quiet.");
      if (invited && ((item.host === context.host && item.id === context.currentSession) ||
          includesCredential([item.title, item.snippet]) ||
          !belongsToProject(item, local.state, project, lookup))) continue;
      const target = await destination(client, item, local.state, me, projects, lookup);
      if (invited && (target.fixed || target.project_id !== project)) continue;
      const scan = await readSnapshot(item, workspace, adapters[item.host].transcript,
        invited ? cwd => matchesProject(lookup(cwd), project) : undefined);
      if (!scan) throw new Error("Session contains an off command.");
      const messages = snapshotMessages(item, scan, local.state, context.config, target.engineLastSeq, target.session_id, readControl(local).aliases);
      if (!messages.length) throw new Error("No conversational messages to import.");
      if (invited && messages.some(isSetupMessage)) continue;
      Object.assign(entry, target, {
        prescreen: prescreen(item, target, messages, workspace, lookup, agentReview),
        dataDir: local.dataDir, privacyGen: local.state.privacyGen ?? 0,
        ...writeControl(readControl(local)),
        message_ids: messages.map(m => m.message_id),
        message_hashes: Object.fromEntries(messages.map(m => [m.message_id, hash(m)])),
        messages_total: messages.length,
      });
      if (agentReview && !agentOmission(entry)) evidence.set(entry, agentEvidence(item, messages));
    } catch (error) { entry.blocked = safeLabel(error.message); }
    if (invited) {
      // Do not persist another project's titles, paths or selectable numbers.
      if (entry.blocked) unverified = true;
      if (!evidence.get(entry)?.some(Boolean)) continue;
    }
    if (entry.blocked) entry.prescreen = { group: "exclude", reason: "blocked" };
    entries.push(entry);
  }
  const id = randomUUID();
  const value = { id, host: context.host, fingerprint: context.fingerprint, owner: historyOwner(context.config.url, me), workspace,
    workspace_name: safeLabel(path.basename(workspace)), days, scanned_at: new Date(scanned).toISOString(),
    entries, warnings: found.warnings, ...(invited ? { invitation: {
      project, scope, name: projectLabel(projects[0]),
      initiator: context.currentSession ? hash(context.currentSession) : null,
    } } : {}) };
  if (agentReview) {
    if (invited) {
      // Discovery can take long enough for the caller or project to change.
      const latest = await verifyDestination(context.config);
      const fresh = await projectWorkspace(context, latest, client, project, scope, workspace);
      value.entries = entries.filter(entry => {
        try { return belongsToProject(entry, checkSnapshot(context, entry).state, project, fresh.lookup); }
        catch { unverified = true; return false; }
      });
      if (unverified) value.warnings.push("Some sessions could not be verified and were skipped.");
      for (const entry of value.entries) entry.reviewed = true;
    } else {
      for (const entry of evidence.keys()) {
        try { checkSnapshot(context, entry); }
        catch { evidence.set(entry, null); }
      }
    }
    const packet = await agentPacket(value, evidence, client, projects, lookup(workspace).matches);
    if (invited) assertCurrent(context);
    atomicJson(manifestPath(context, "previews", id), value);
    return packet;
  }
  atomicJson(manifestPath(context, "previews", id), value);
  return {
    preview_id: id, workspace: value.workspace_name, days, scanned_at: value.scanned_at,
    model_review: { status: "not_run", eligible: entries.filter(e => e.prescreen.model_eligible).length,
      note: "Git matches are candidates only. No model review performed. Offer agent-preview with explicit consent to show short excerpts to the current agent." },
    note: "Whole sessions as of this preview are selected by last activity; older messages can be included.",
    groups: Object.fromEntries(["recommend", "review", "fixed", "exclude"].map(group =>
      [group, entries.filter(e => e.prescreen.group === group).length])),
    sessions: entries.map((e, index) => ({ number: index + 1, prescreen: e.prescreen,
      suggested_project_name: e.prescreen.suggested_project_id ?
        safeLabel(projects.find(p => p.id === e.prescreen.suggested_project_id)?.name) : null,
      source_key: e.source_key, host: e.host, source_session_id: e.id, ...(e.partial ? { partial: e.partial } : {}),
      last_active_at: Number.isFinite(e.time) && Math.abs(e.time) <= 8.64e15 ? new Date(e.time).toISOString() : null,
      destination: e.destination ?? "blocked", project_id: e.project_id ?? null, reason: e.reason,
      project_name: e.project_id ? safeLabel(projects.find(p => p.id === e.project_id)?.name || e.project_id) : null,
      candidates: e.candidates, evidence: e.evidence, messages_total: e.messages_total ?? 0, blocked: e.blocked })),
    warnings: found.warnings,
  };
}

export async function start(context, previewId, choices, { ask, project } = {}) {
  const prepared = readJson(manifestPath(context, "previews", previewId));
  if (prepared.stage === "locate" || !Array.isArray(prepared.entries)) throw new Error("Preview the project conversations first.");
  if (prepared.fingerprint !== context.fingerprint || prepared.host !== context.host) throw new Error("Preview belongs to another connection.");
  if (project !== undefined && prepared.invitation?.project !== project) throw new Error("Select the original project preview.");
  if (prepared.invitation && (prepared.id !== previewId ||
      prepared.invitation.initiator !== (context.currentSession ? hash(context.currentSession) : null))) {
    throw new Error("Return to the conversation that requested this project preview.");
  }
  if (!Array.isArray(choices)) throw new Error("Choices must be a unique session list.");
  choices = choices.map(choice => {
    if (!choice || typeof choice !== "object") throw new Error("Invalid session choice.");
    if (!Object.hasOwn(choice, "number")) return choice;
    const { number, ...rest } = choice;
    if (!Number.isSafeInteger(number) || number < 1 || number > prepared.entries.length || Object.hasOwn(rest, "source_key")) {
      throw new Error("Invalid preview number.");
    }
    return { source_key: prepared.entries[number - 1].source_key, ...rest };
  });
  if (new Set(choices.map(c => c.source_key)).size !== choices.length) throw new Error("Choices must be a unique session list.");
  const selected = [];
  for (const choice of choices) {
    const item = prepared.entries.find(e => e.source_key === choice.source_key);
    if (!item) throw new Error("A choice is outside the preview.");
    if (choice.destination === "skip") continue;
    if (item.blocked || item.prescreen?.group === "exclude") throw new Error("A selected session is blocked; preview it again.");
    if (!["personal", "project"].includes(choice.destination) || (choice.destination === "project") !== Boolean(choice.project_id)) throw new Error("Confirm a personal or project destination for every selected session.");
    const projectId = choice.project_id ?? null;
    checkSelection(prepared, item, projectId);
    if (item.fixed && projectId !== item.project_id) throw new Error("An existing binding cannot move to another destination.");
    selected.push({ ...item, destination: choice.destination, project_id: projectId });
  }
  if (!selected.length) return { state: "empty", message: "No sessions selected; no import task created." };
  const me = await verifyDestination(context.config);
  const owner = historyOwner(context.config.url, me);
  if (prepared.owner && prepared.owner !== owner) throw new Error("The import destination changed. Preview again.");
  // The preview identity is also the idempotency key. A repeated start cannot
  // silently turn a previous confirmation into a different upload.
  const file = manifestPath(context, "tasks", previewId);
  let task;
  if (hasCheckpoint(file)) {
    task = readJson(file);
    if (task.choices_digest !== hash(choices)) throw new Error("This preview was already confirmed differently; create a new preview.");
  }
  if (prepared.invitation && !task?.batch_id) {
    const { project, scope } = prepared.invitation;
    if (!task) {
      if (!ask) throw new Error("The person must confirm this project's selected conversations.");
      if (!await askPerson(ask, importQuestion(context, prepared, selected))) {
        return { state: "cancelled", message: "No conversations were imported." };
      }
      if (hash(readJson(manifestPath(context, "previews", previewId))) !== hash(prepared)) {
        throw new Error("The preview changed during confirmation. Preview again.");
      }
    }
    assertCurrent(context);
    const client = createClient(context.config);
    const current = await verifyDestination(context.config);
    const { lookup } = await projectWorkspace(context, current, client, project, scope, prepared.workspace);
    for (const item of selected) {
      const { state } = checkSnapshot(context, item);
      const target = await destination(client, item, state, current, [], lookup);
      if (target.fixed || target.project_id !== project || target.session_id !== item.session_id ||
          !belongsToProject(item, state, project, lookup)) throw new Error("Session destination changed. Preview again.");
    }
    assertCurrent(context);
  }
  if (!task) {
    task = { ...prepared, owner, entries: selected, choices_digest: hash(choices),
      request_id: previewId, device_id: importDeviceId(context),
      state: "registering", generation: 0, revision: 0, worker_id: null, batch_id: null };
    atomicJson(file, task);
  }
  if (!task.batch_id) {
    const body = { request_id: task.request_id, device_id: task.device_id,
      workspace_name: task.workspace_name, days: task.days, scanned_at: task.scanned_at,
      sessions: task.entries.map(e => ({ source_key: e.source_key, host: e.host,
        source_session_id: e.id, session_id: e.session_id, destination: e.destination,
        project_id: e.project_id, messages_total: e.messages_total })) };
    const made = await createClient(context.config).createImport(body, deadline(60000));
    task.batch_id = made.id; task.state = "queued";
    atomicJson(file, task);
  }
  return { id: task.batch_id, request_id: task.request_id, state: task.state };
}

export async function status(context, id) {
  await verifyDestination(context.config);
  const client = createClient(context.config);
  return id ? client.getImport(id, deadline(10000)) : client.listImports(deadline(10000));
}

export async function resume(context, id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("Invalid import ID.");
  const owner = historyOwner(context.config.url, await verifyDestination(context.config));
  const remote = await createClient(context.config).getImport(id, deadline(10000));
  if (remote.id !== id || !remote.request_id) throw new Error("Cannot verify the original import.");
  const found = localTasks(context).find(({ task }) => task.request_id === remote.request_id) ??
    previousCheckpoint(context, remote, (task, fingerprint) =>
      task.owner === owner && task.host === context.host && task.fingerprint === fingerprint &&
      task.request_id === remote.request_id && task.batch_id === remote.id);
  if (!found || found.task.host !== context.host || (found.task.owner && found.task.owner !== owner) ||
      (found.task.batch_id && found.task.batch_id !== id)) {
    throw new Error("Resume from the original device and plugin connection. No verified upload checkpoint was found.");
  }
  if (found.task.fingerprint !== context.fingerprint) {
    if (found.task.owner !== owner) throw new Error("The previous import identity was not verified. Preview again.");
    found.task.previous_fingerprint = found.task.fingerprint;
  }
  Object.assign(found.task, { owner, fingerprint: context.fingerprint, state: "queued", batch_id: id, retry: true });
  atomicJson(found.file, found.task);
  return { id, state: "queued" };
}
