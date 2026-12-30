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
import { assertCurrent, belongsToProject, checkSelection, inReview, locationDigest, manualReceipt, projectLabel, projectWorkspace, validateScope } from "./project-scope.mjs";
import { includesCredential, isSetupMessage } from "#everos/credentials";
import { askPerson, importQuestion } from "#everos/history-choice";
import { adapters, pluginHosts } from "#everos/history-inputs";
import { previousImports } from "./previous-imports.mjs";
import { agentEvidence, agentOmission, agentPacket } from "./agent-review.mjs";
import { prescreen } from "./prescreen.mjs";
import { discover, sourcesFor, stamp } from "#everos/history-catalog";
import { localState, readSnapshot, verifyDestination } from "./transfer.mjs";
import { useChinese } from "../../connection/connection-summary.js";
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
// Old automatic imports have no independent, user-confirmed selection.
export const legacyPersonal = task => task.days === "all_personal";
export function requireConfirmedScope(task) {
  if (legacyPersonal(task)) throw new Error("Start a new personal import and confirm the folders first.");
}
export const MAX_SESSIONS = 1000;


export function taskContext(host, env = process.env) {
  if (!pluginHosts.includes(host)) throw new Error("Unknown initiating plugin host.");
  if (!Object.hasOwn(adapters, host)) throw new Error("History import is unavailable for this assistant.");
  const config = loadConfig(env, { assistant: host });
  if (!config.url || !config.key) throw new Error(onboarding(config, env));
  const fingerprint = hash(connectionKey(config));
  const { dir, sourceRoots } = importLocation(config.dataDir, fingerprint, env, sourcesFor(env));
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
  const roots = [...new Set([item.cwd,...(item.workspaces ?? [])])];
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

// Both approval paths pin the exact message set without writing a transcript
// to the task file. Only registration metadata leaves the device at create time.
export function frozenMessages(local, messages) {
  return {
    dataDir: local.dataDir, privacyGen: local.state.privacyGen ?? 0,
    ...writeControl(readControl(local)),
    message_ids: messages.map(m => m.message_id),
    message_hashes: Object.fromEntries(messages.map(m => [m.message_id, hash(m)])),
    messages_total: messages.length,
  };
}

export async function preview(context, workspacePath, days, { agentReview = false, approved, project, scope, claimReview, source, askRoots, selected=[], description, background } = {}) {
  if (source !== undefined && (typeof source !== "string" || !Object.hasOwn(adapters, source))) {
    throw new Error("Unknown history source.");
  }
  const invited = project !== undefined || scope !== undefined;
  const multi=Array.isArray(workspacePath);
  if (multi && (!invited || !askRoots || !workspacePath.length)) throw new Error("Choose folders for a private project review.");
  if (invited) {
    validateScope(project, scope);
    if (!agentReview) throw new Error("Use agent-preview for an invited project.");
    if ((multi ? workspacePath : [workspacePath]).some(dir=>typeof dir!=="string" || !path.isAbsolute(dir) || dir.includes("\0"))) {
      throw new Error("An absolute project workspace is required.");
    }
  }
  if (typeof agentReview !== "boolean" || (agentReview && approved !== true)) {
    throw new Error("Explicit approval is required for the current agent to see short session excerpts.");
  }
  const evidence = new Map();
  if (!Number.isInteger(days) || days < 1 || days > 7) throw new Error("Choose a whole number from 1 to 7 days.");
  const workspace = multi ? workspacePath.map(directoryForImport) : directoryForImport(workspacePath);
  const client = createClient(context.config);
  const me = await verifyDestination(context.config);
  // Capability is checked before any registration or upload. Do not silently
  // fall back to the old personal-only foreground importer on an older engine.
  let firstPage;
  try { firstPage = await client.listImports(deadline(10000)); }
  catch (error) { if (serviceFailure(error) === "missing") throw new Error("This engine needs an upgrade for history import tasks."); throw error; }
  let checked = invited ? await projectWorkspace(context, me, client, project, scope, workspace) : null;
  if (multi) {
    if (selected.some((item,i)=>item.dir!==checked.roots[i].dir || item.signature!==checked.roots[i].signature)) {
      throw new Error("A discovered folder changed. Request a new review.");
    }
    const zh=useChinese(context.config);
    const list=checked.roots.map(({dir,manual},i)=>"#"+(i+1)+" "+dir+"  "+
      (manual ? (zh?"逐条手选":"manual only") : "Git")).join("\n");
    const target=[me.space_id,projectLabel(checked.projects[0]),project].filter(Boolean).join(" / ");
    const sources=source ?? Object.keys(adapters).join(", ");
    const note=description ? "\n"+description : "";
    const question=zh ? `为 ${target} 筛选最近 ${days} 天的对话？\n${sources}\n${list}${note}\n仅本次使用这些位置，不改日常关联。助手模型可能在云端处理项目简介、所选位置的 README 摘要、标题和过滤后的对话片段。稍后单独确认上传。`
      : `Review the last ${days} days for ${target}?\n${sources}\n${list}${note}\nOne-time locations only. The assistant's model may process project context, selected README summaries, titles and filtered excerpts off device. Import requires separate confirmation.`;
    claimReview?.();
    if (!await askPerson(askRoots,{question,label:zh?"确认筛选范围":"Review locations",choices:zh?["确认筛选","跳过"]:["Review","Skip"]})) {
      return {state:"skipped",message:"Folder review skipped. No history imported."};
    }
    checked=await projectWorkspace(context,await verifyDestination(context.config),client,project,scope,workspace,checked.revision);
    await checked.checkDirectories(workspace);
  } else if (invited) claimReview?.();
  const projects = checked?.projects ?? await Promise.all((me.projects ?? []).filter(p => p.access !== "viewer")
    .map(p => client.getProject(p.id, deadline(10000))));
  const earlier = invited ? await previousImports(client, firstPage, project) : null;
  if (invited) assertCurrent(context);
  const scanned = Date.now();
  const found = await discover(workspace, source === undefined ? Object.keys(adapters) : [source], { recent: true, sourceRoots: context.sourceRoots, agentReview });
  const lookup = checked?.lookup ?? directoryLookup(projects);
  const entries = [];
  let unverified = false;
  const skipped={outside:0,existing:0,other:0};
  const collisions=new Set();
  const seenSessions=new Map();
  for (const item of found.items.filter(i => i.time_unknown || (i.time >= scanned - days * 86400000 && i.time <= scanned))) {
    const entry = { ...item, source_key: hash(item.key), source_session_id: item.id };
    delete entry.snippet;
    try {
      if (item.time_unknown) throw new Error("Session activity time is missing or invalid; inspect this source before importing.");
      const local = localState(item, context.config, { allowProject: true, sourceRoots: context.sourceRoots });
      if (local.blocked) throw new Error(local.blocked);
      if (scanned - item.mtime < 10000) throw new Error("Session is active; retry after it becomes quiet.");
      const visited=new Set();
      const inspect=dir=>{ visited.add(dir); return lookup(dir); };
      if (invited && ((item.host === context.host && item.id === context.currentSession) ||
          includesCredential([item.title, item.snippet]) ||
          !belongsToProject(item, local.state, project, inspect))) { skipped.outside++; continue; }
      if (earlier?.skip(entry.source_key, local.state.engineSessionId ?? sessionIdFor(item.id))) {
        skipped.existing++;
        continue;
      }
      const target = await destination(client, item, local.state, me, projects, inspect);
      if (invited && (target.fixed || target.project_id !== project)) { skipped.existing++; continue; }
      if (multi) {
        if (seenSessions.has(target.session_id)) { collisions.add(target.session_id); skipped.other++; continue; }
        seenSessions.set(target.session_id,item.key);
        await checked.checkDirectories(visited);
      }
      const scan = await readSnapshot(item, workspace, adapters[item.host].transcript,
        invited ? cwd => inReview(inspect(cwd), project) : undefined);
      if (!scan) throw new Error("Session contains an off command.");
      const messages = snapshotMessages(item, scan, local.state, context.config, target.engineLastSeq, target.session_id, readControl(local).aliases);
      if (!messages.length) throw new Error("No conversational messages to import.");
      if (invited && messages.some(isSetupMessage)) { skipped.other++; continue; }
      Object.assign(entry, target, {
        prescreen: prescreen(item, target, messages, workspace, inspect, agentReview),
        ...frozenMessages(local, messages),
      });
      if (multi && entry.prescreen.model_eligible) {
        await checked.checkDirectories(visited);
        entry.review_dirs=[...visited];
        const used=entry.review_dirs.map(lookup);
        entry.root_numbers=checked.roots.flatMap((root,i)=>used.some(e=>e.selectedRoot===root.dir)?[i+1]:[]);
        if (used.some(e=>e.manual)) entry.prescreen={...entry.prescreen,group:"review",reason:"manual_root"};
        entry.location_digest=locationDigest(entry,lookup);
      }
      if (agentReview && !agentOmission(entry)) evidence.set(entry, agentEvidence(item, messages));
    } catch (error) { entry.blocked = safeLabel(error.message); }
    if (invited) {
      // Do not persist another project's titles, paths or selectable numbers.
      if (entry.blocked) unverified = true;
      if (!evidence.get(entry)?.some(Boolean)) { skipped.other++; continue; }
    }
    if (entry.blocked) entry.prescreen = { group: "exclude", reason: "blocked" };
    entries.push(entry);
  }
  const id = randomUUID();
  if (collisions.size) unverified=true;
  const roots=checked?.roots?.map(root=>({...root,label:safeLabel(path.basename(root.dir))}));
  const value = { id, host: context.host, fingerprint: context.fingerprint, owner: historyOwner(context.config.url, me), workspace:multi ? workspace[0] : workspace,
    workspace_name: multi ? projectLabel(projects[0]).slice(0,96) : safeLabel(path.basename(workspace)), days, scanned_at: new Date(scanned).toISOString(),
    entries, warnings: found.warnings, ...(invited ? { invitation: {
      project, scope, name: projectLabel(projects[0]),
      ...(multi && {roots,revision:checked.revision,source:source??null,space:me.space_id??null}),
      initiator: context.currentSession ? hash(context.currentSession) : null,
    } } : {}) };
  if (agentReview) {
    if (invited) {
      // Discovery can take long enough for the caller or project to change.
      const latest = await verifyDestination(context.config);
      const fresh = await projectWorkspace(context, latest, client, project, scope, workspace,checked.revision);
      value.entries = entries.filter(entry => {
        try { return !collisions.has(entry.session_id) && belongsToProject(entry, checkSnapshot(context, entry).state, project, fresh.lookup); }
        catch { unverified = true; return false; }
      });
      if (value.entries.length !== entries.length) {
        unverified = true;
        skipped.other += entries.length - value.entries.length;
      }
      if (multi) await fresh.checkDirectories(new Set(value.entries.flatMap(e=>e.review_dirs)));
      if (unverified) value.warnings.push("Some sessions could not be verified and were skipped.");
      for (const entry of value.entries) entry.reviewed = true;
    } else {
      for (const entry of evidence.keys()) {
        try { checkSnapshot(context, entry); }
        catch { evidence.set(entry, null); }
      }
    }
    const packet = await agentPacket(value, evidence, client, projects, multi ? [] : lookup(workspace).matches,description,background);
    if (earlier) packet.previous_imports = earlier.summary();
    if (multi) {
      packet.skipped=skipped;
      for (const entry of value.entries) {
        const parts=evidence.get(entry);
        entry.review_title=parts?.[0];
      }
    }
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
  if (prepared.stage === "locate" || legacyPersonal(prepared) || !Array.isArray(prepared.entries)) throw new Error("Preview the project conversations first.");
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
  let selected = [];
  for (const choice of choices) {
    const item = prepared.entries.find(e => e.source_key === choice.source_key);
    if (!item) throw new Error("A choice is outside the preview.");
    if (choice.destination === "skip") continue;
    if (item.blocked || item.prescreen?.group === "exclude") throw new Error("A selected session is blocked; preview it again.");
    if (!["personal", "project"].includes(choice.destination) || (choice.destination === "project") !== Boolean(choice.project_id)) throw new Error("Confirm a personal or project destination for every selected session.");
    const projectId = choice.project_id ?? null;
    checkSelection(prepared, item, projectId, true);
    if (item.fixed && projectId !== item.project_id) throw new Error("An existing binding cannot move to another destination.");
    selected.push({ ...item, destination: choice.destination, project_id: projectId });
  }
  if (selected.length > MAX_SESSIONS) throw new Error("Select up to 1,000 conversations per batch. Review the remainder separately.");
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
      const accepted=[];
      for (const item of selected) {
        if (item.prescreen.reason==="manual_root") {
          const zh=useChinese(context.config);
          const number=prepared.entries.findIndex(e=>e.source_key===item.source_key)+1;
          const roots=item.root_numbers.map(n=>prepared.invitation.roots[n-1].dir).join("\n");
          const detail=[prepared.invitation.name,"#"+number,item.host,new Date(item.time).toISOString().slice(0,16),
            item.review_title || (zh?"无标题":"Untitled")].join(" · ")+"\n"+roots;
          const question=zh ? `这段对话只能通过目录确认。将它加入待上传清单？\n${detail}\n共 ${item.messages_total} 条消息，稍后仍需确认整批上传。`
            : `Include this folder-only conversation in the proposed batch?\n${detail}\n${item.messages_total} messages. The batch still requires confirmation.`;
          if (!await askPerson(ask,{question,label:zh?"手选历史对话":"Select conversation",choices:zh?["加入清单","跳过这条"]:["Include","Skip this one"]})) continue;
          item.manual_receipt=manualReceipt(prepared,item);
        }
        accepted.push(item);
      }
      selected=accepted;
      if (!selected.length) return {state:"empty",message:"No sessions selected. No import task created."};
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
    if (task) selected=task.entries;
    const checked = await projectWorkspace(context,current,client,project,scope,
      prepared.invitation.roots?.map(r=>r.dir) ?? prepared.workspace,prepared.invitation.revision);
    const {lookup}=checked;
    for (const item of selected) {
      checkSelection(prepared,item,project);
      if (checked.roots) await checked.checkDirectories(item.review_dirs);
      const { state } = checkSnapshot(context, item);
      const target = await destination(client, item, state, current, [], lookup);
      if (target.fixed || target.project_id !== project || target.session_id !== item.session_id ||
          !belongsToProject(item, state, project, lookup)) throw new Error("Session destination changed. Preview again.");
    }
    assertCurrent(context);
  }
  task ??= saveTask(context, { ...prepared, id: previewId, owner, entries: selected, choices_digest: hash(choices) });
  return registerTask(context, file, task);
}

export function saveTask(context, prepared) {
  const task = { ...prepared, request_id: prepared.id, device_id: importDeviceId(context),
    state: "registering", generation: 0, revision: 0, worker_id: null, batch_id: null };
  atomicJson(manifestPath(context, "tasks", prepared.id), task);
  return task;
}

export async function registerTask(context, file, task) {
  requireConfirmedScope(task);
  if (!task.batch_id) {
    const body = { request_id: task.request_id, device_id: task.device_id,
      workspace_name: task.workspace_name, days: task.days, scanned_at: task.scanned_at,
      sessions: task.entries.map(e => ({ source_key: e.source_key, host: e.host,
        source_session_id: e.id, session_id: e.session_id, destination: e.destination,
        project_id: e.project_id, messages_total: e.messages_total })) };
    let made;
    try { made = await createClient(context.config).createImport(body, deadline(60000)); }
    catch (error) {
      if (serviceFailure(error) === "conflict") {
        throw new Error("Registration conflict. Check earlier import status and preview the remaining conversations again. No new batch was registered.");
      }
      throw error;
    }
    if (!made?.id || (task.personal &&
        (made.request_id !== task.request_id || made.days !== task.days))) {
      throw new Error("Server did not confirm the requested history range.");
    }
    task.batch_id = made.id; task.state = "queued";
    delete task.error;
    atomicJson(file, task);
    if (task.invitation) {
      const scope = hash([task.owner, context.host, task.invitation.project]);
      try {
        atomicJson(manifestPath(context, path.join("reminders", scope), task.request_id), { id: task.batch_id });
      } catch { /* Optional notice. Never fail or replay an accepted registration. */ }
    }
  }
  // Individual review can narrow the original proposal. Count the actual
  // checkpoint, including when an earlier registration is returned.
  return { id: task.batch_id, request_id: task.request_id, state: task.state, selected_count: task.entries.length };
}

// A registration may have reached the engine even if its reply was lost.
// Offer only the original request on this device, never a new history scan.
function unregisteredPersonal(context, owner) {
  return localTasks(context).filter(({task}) => task.personal && !legacyPersonal(task) &&
    !task.batch_id && task.owner === owner && task.host === context.host &&
    task.fingerprint === context.fingerprint && ["interrupted", "registering"].includes(task.state));
}

export async function status(context, id) {
  const me = await verifyDestination(context.config);
  const client = createClient(context.config);
  if (id) return client.getImport(id, deadline(10000));
  const result = await client.listImports(deadline(10000));
  const local = unregisteredPersonal(context, historyOwner(context.config.url, me));
  if (!local.length) return result;
  return { ...result, pending_registration: local.map(({task}) => ({
    request_id: task.request_id, state: task.state, sessions: task.entries.length,
  })) };
}

export async function resume(context, id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("Invalid import ID.");
  const me = await verifyDestination(context.config);
  const owner = historyOwner(context.config.url, me);
  const client = createClient(context.config);
  const pending = unregisteredPersonal(context, owner).find(({task}) => task.request_id === id);
  if (pending) {
    if (!context.config.isCurrent() || context.config.envKey || !context.config.subject) {
      throw new Error("Reconnect the original personal account before resuming.");
    }
    return registerTask(context, pending.file, pending.task);
  }
  const remote = await client.getImport(id, deadline(10000));
  if (remote.id !== id || !remote.request_id) throw new Error("Cannot verify the original import.");
  requireConfirmedScope(remote);
  if (remote.resume_available === false) {
    throw new Error("This import is still active or finished. Check progress before retrying.");
  }
  const found = localTasks(context).find(({ task }) => task.request_id === remote.request_id) ??
    previousCheckpoint(context, remote, (task, fingerprint) =>
      task.owner === owner && task.host === context.host && task.fingerprint === fingerprint &&
      task.request_id === remote.request_id && task.batch_id === remote.id);
  if (!found || found.task.host !== context.host || (found.task.owner && found.task.owner !== owner) ||
      (found.task.batch_id && found.task.batch_id !== id)) {
    throw new Error("Resume from the original device and plugin connection. No verified upload checkpoint was found.");
  }
  requireConfirmedScope(found.task);
  const invitation = found.task.invitation;
  if (invitation) {
    const {project, scope, roots, revision} = invitation;
    if (!Array.isArray(remote.sessions) || !remote.sessions.length ||
        !remote.sessions.every(row => row.destination === "project" && row.project_id === project)) {
      throw new Error("Cannot verify the original project for this import.");
    }
    await projectWorkspace(context, me, client, project, scope,
      roots?.map(root => root.dir) ?? found.task.workspace, revision);
    assertCurrent(context);
  }
  if (found.task.fingerprint !== context.fingerprint) {
    if (found.task.owner !== owner) throw new Error("The previous import identity was not verified. Preview again.");
    found.task.previous_fingerprint = found.task.fingerprint;
  }
  Object.assign(found.task, { owner, fingerprint: context.fingerprint, state: "queued", batch_id: id, retry: true });
  atomicJson(found.file, found.task);
  return { id, state: "queued" };
}
