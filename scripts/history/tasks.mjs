/** Local manifests retain recovery facts; server batches own cross-device progress. */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { adapters, pluginHosts } from "./adapters.mjs";
import { agentEvidence, agentOmission, agentPacket } from "./agent-review.mjs";
import { prescreen } from "./prescreen.mjs";
import { discover, hosts, stamp } from "./catalog.mjs";
import { localState, readSnapshot, verifyDestination } from "./transfer.mjs";
import { onboarding } from "../../claude-code/hooks/scripts/lib/connection.js";
import { loadConfig } from "../../claude-code/hooks/scripts/lib/config.js";
import { createClient, deadline } from "../../claude-code/hooks/scripts/lib/everos.js";
import { connectionKey, sessionIdFor } from "../../claude-code/hooks/scripts/lib/state.js";
import { normalizeRemote } from "../../claude-code/hooks/scripts/lib/anchors.js";
import { syncCompactionPolicy } from "../../claude-code/hooks/scripts/lib/compaction.js";
import { ensureMessageId } from "../../claude-code/hooks/scripts/lib/sync-history.js";
import { parseCommand } from "../../claude-code/hooks/scripts/lib/command-input.js";
import { historyOwner } from "../../claude-code/hooks/scripts/lib/history-owner.js";

export const hash = value => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
export const safeLabel = value => {
  const text = stripVTControlCharacters(String(value ?? "")).replace(/[\p{Cc}\p{Cf}]/gu, " ");
  return /evr-|evk[_-]|sk-|bearer|password|api[_-]?key|secret|token/i.test(text) ? "Workspace" : text.slice(0, 160);
};

export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + randomUUID() + ".tmp";
  let fd;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
    // Persist the rename as well as the file contents before any HTTP write.
    // Windows does not expose a directory descriptor through Node's fs API.
    if (process.platform !== "win32") {
      const parent = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function taskContext(host, env = process.env) {
  if (!pluginHosts.includes(host)) throw new Error("Unknown initiating plugin host.");
  const config = loadConfig(env, { assistant: host });
  if (!config.url || !config.key) throw new Error(onboarding(config, env));
  const fingerprint = hash(connectionKey(config));
  const dir = path.join(config.dataDir, "history-imports", fingerprint);
  const sourceRoots = env.EVEROS_HISTORY_SOURCES ? readJson(env.EVEROS_HISTORY_SOURCES) : hosts;
  return { host, config, dir, fingerprint, sourceRoots };
}

export function manifestPath(context, kind, id) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error("Invalid local task identity.");
  return path.join(context.dir, kind, id + ".json");
}

function spelling(kind, value) {
  // macOS resolves /tmp and /var to /private. Match these two system aliases
  // without following arbitrary server-provided paths on the user's machine.
  if (process.platform === "darwin" && kind === "path" && /^\/(tmp|var)\//.test(value)) {
    return "path=/private" + value;
  }
  return kind === "git_remote" ? `git_remote=${normalizeRemote(value)}` : `${kind}=${value}`;
}

function workspaceAnchors(cwd) {
  try {
    const directory = fs.realpathSync(cwd);
    if (!fs.statSync(directory).isDirectory()) return null;
    fs.accessSync(directory, fs.constants.R_OK | fs.constants.X_OK);
    const probe = args => execFileSync("git", ["-C", directory, ...args], {
      encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    // A cold Git process can miss the deadline. Retry that read once before
    // the preview caches unknown evidence for every session in the directory.
    const git = args => {
      try { return probe(args); }
      catch (error) {
        if (error.code !== "ETIMEDOUT") throw error;
        return probe(args);
      }
    };
    let top;
    try { top = git(["rev-parse", "--show-toplevel"]); }
    catch (error) {
      // A readable non-repository still has a path anchor. A broken or
      // inaccessible checkout is unknown, not evidence of personal scope.
      if (error.status !== 128) return null;
      for (let dir = directory; ; dir = path.dirname(dir)) {
        if (fs.lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false })) return null;
        if (dir === path.dirname(dir)) break;
      }
      return [{ kind: "path", value: directory }];
    }
    let remote;
    try { remote = normalizeRemote(git(["config", "--get", "remote.origin.url"])); }
    catch (error) { if (error.status !== 1) return null; }
    return [...(remote ? [{ kind: "git_remote", value: remote }] : []), { kind: "path", value: top }];
  } catch { return null; }
}

export function inspectDirectory(cwd, projects, includeRoot = false) {
  const anchors = workspaceAnchors(cwd);
  const wanted = new Set((anchors ?? []).map(a => spelling(a.kind, a.value)));
  const matched = [];
  for (const project of projects) {
    const hits = (project.anchors ?? []).filter(a => wanted.has(spelling(a.kind, a.value)));
    if (hits.length) {
      matched.push({ id: project.id, name: safeLabel(project.name),
        anchors: hits.map(a => ({ kind: a.kind, value: safeLabel(a.kind === "git_remote" ? normalizeRemote(a.value) : a.value) })) });
    }
  }
  return { workspace: safeLabel(cwd), readable: anchors !== null, matches: matched,
    ...(includeRoot ? { root: anchors?.find(a => a.kind === "path")?.value } : {}) };
}

export async function destination(client, item, state, me, projects, lookup = cwd => inspectDirectory(cwd, projects)) {
  const sessionId = state.engineSessionId ?? sessionIdFor(item.id);
  let existing;
  try { existing = await client.getSession(sessionId, deadline(10000)); }
  catch (error) { if (error.status !== 404) throw error; }
  const named = projectId => ({ destination: projectId ? "project" : "personal", project_id: projectId ?? null });
  const locked = state.destination === "personal" ? null
    : state.destination === "project" ? (state.boundProject?.id ?? state.project?.id) : undefined;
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

export function snapshotMessages(item, scan, state, config, engineLastSeq, engineSessionId, hermesAliases) {
  const tagged = adapters[item.host].transcript.scanToTaggedMessages(scan, {
    userId: config.subject ?? "user", agentId: item.host, prompts: state.prompts,
    engineSessionId: engineSessionId ?? state.engineSessionId ?? sessionIdFor(item.id),
    hermesAliases,
    includeCompactions: "all", emptyCompactionSummary: false,
  }).filter(t => t.message.role !== "user" || parseCommand(t.message.content) === null);
  const allowed = syncCompactionPolicy(scan, state, { engineLastSeq, transcriptPath: item.file });
  return tagged.filter(t => !t.compactionId || allowed.has(t.compactionId)).map(t => ensureMessageId(t.message));
}

export function checkSnapshot(context, item) {
  const local = localState(item, context.config, { allowProject: true, sourceRoots: context.sourceRoots });
  if (local.blocked || (local.state.privacyGen ?? 0) !== item.privacyGen ||
      local.hermesControlStamp !== item.hermesControlStamp || stamp(item) !== item.stamp) {
    throw new Error("Session changed; preview again.");
  }
  return local;
}

export async function preview(context, workspacePath, days, { agentReview = false, approved, source } = {}) {
  if (source !== undefined && (typeof source !== "string" || !Object.hasOwn(adapters, source))) {
    throw new Error("Unknown history source.");
  }
  if (typeof agentReview !== "boolean" || (agentReview && approved !== true)) {
    throw new Error("Explicit approval is required for the current agent to see short session excerpts.");
  }
  const evidence = new Map();
  if (!Number.isInteger(days) || days < 1 || days > 7) throw new Error("Choose a whole number from 1 to 7 days.");
  const workspace = fs.realpathSync(workspacePath);
  if (!fs.statSync(workspace).isDirectory()) throw new Error("Workspace must be a directory.");
  const client = createClient(context.config);
  const me = await verifyDestination(context.config);
  // Capability is checked before any registration or upload. Do not silently
  // fall back to the old personal-only foreground importer on an older engine.
  try { await client.listImports(deadline(10000)); }
  catch (error) { if (error.status === 404) throw new Error("This engine needs an upgrade for history import tasks."); throw error; }
  const projects = await Promise.all((me.projects ?? []).filter(p => p.access !== "viewer")
    .map(p => client.getProject(p.id, deadline(10000))));
  const scanned = Date.now();
  const found = await discover(workspace, source === undefined ? Object.keys(adapters) : [source], { recent: true, sourceRoots: context.sourceRoots, agentReview });
  const directories = new Map();
  const lookup = dir => {
    if (!directories.has(dir)) directories.set(dir, inspectDirectory(dir, projects, true));
    return directories.get(dir);
  };
  const entries = [];
  for (const item of found.items.filter(i => i.time_unknown || (i.time >= scanned - days * 86400000 && i.time <= scanned))) {
    const entry = { ...item, source_key: hash(item.key), source_session_id: item.id };
    delete entry.snippet;
    try {
      if (item.time_unknown) throw new Error("Session activity time is missing or invalid; inspect this source before importing.");
      const local = localState(item, context.config, { allowProject: true, sourceRoots: context.sourceRoots });
      if (local.blocked) throw new Error(local.blocked);
      if (scanned - item.mtime < 10000) throw new Error("Session is active; retry after it becomes quiet.");
      const target = await destination(client, item, local.state, me, projects, lookup);
      const scan = await readSnapshot(item, workspace, adapters[item.host].transcript);
      if (!scan) throw new Error("Session contains an off command.");
      const messages = snapshotMessages(item, scan, local.state, context.config, target.engineLastSeq, target.session_id, local.hermesAliases);
      if (!messages.length) throw new Error("No conversational messages to import.");
      Object.assign(entry, target, {
        prescreen: prescreen(item, target, messages, workspace, lookup, agentReview),
        dataDir: local.dataDir, privacyGen: local.state.privacyGen ?? 0,
        ...(local.hermesControlStamp !== undefined ? { hermesControlStamp: local.hermesControlStamp } : {}),
        ...(local.hermesAliases ? { hermesAliases: local.hermesAliases } : {}),
        message_ids: messages.map(m => m.message_id),
        message_hashes: Object.fromEntries(messages.map(m => [m.message_id, hash(m)])),
        messages_total: messages.length,
      });
      if (agentReview && !agentOmission(entry)) evidence.set(entry, agentEvidence(item, messages));
    } catch (error) { entry.blocked = safeLabel(error.message); }
    if (entry.blocked) entry.prescreen = { group: "exclude", reason: "blocked" };
    entries.push(entry);
  }
  const id = randomUUID();
  const value = { id, host: context.host, fingerprint: context.fingerprint, owner: historyOwner(context.config.url, me), workspace,
    workspace_name: safeLabel(path.basename(workspace)), days, scanned_at: new Date(scanned).toISOString(),
    entries, warnings: found.warnings };
  atomicJson(manifestPath(context, "previews", id), value);
  if (agentReview) {
    for (const entry of evidence.keys()) {
      try { checkSnapshot(context, entry); }
      catch { evidence.set(entry, null); }
    }
    return agentPacket(value, evidence, client, projects, lookup(workspace).matches);
  }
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
      source_key: e.source_key, host: e.host, source_session_id: e.id,
      last_active_at: Number.isFinite(e.time) && Math.abs(e.time) <= 8.64e15 ? new Date(e.time).toISOString() : null,
      destination: e.destination ?? "blocked", project_id: e.project_id ?? null, reason: e.reason,
      project_name: e.project_id ? safeLabel(projects.find(p => p.id === e.project_id)?.name || e.project_id) : null,
      candidates: e.candidates, evidence: e.evidence, messages_total: e.messages_total ?? 0, blocked: e.blocked })),
    warnings: found.warnings,
  };
}

export async function start(context, previewId, choices) {
  const prepared = readJson(manifestPath(context, "previews", previewId));
  if (prepared.fingerprint !== context.fingerprint || prepared.host !== context.host) throw new Error("Preview belongs to another connection.");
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
    if (item.fixed && projectId !== item.project_id) throw new Error("An existing binding cannot move to another destination.");
    selected.push({ ...item, destination: choice.destination, project_id: projectId });
  }
  if (!selected.length) return { state: "empty", message: "No sessions selected; no import task created." };
  const owner = historyOwner(context.config.url, await verifyDestination(context.config));
  if (prepared.owner && prepared.owner !== owner) throw new Error("The import destination changed. Preview again.");
  // The preview identity is also the idempotency key. A repeated start cannot
  // silently turn a previous confirmation into a different upload.
  const file = manifestPath(context, "tasks", previewId);
  let task;
  if (fs.existsSync(file)) {
    task = readJson(file);
    if (task.choices_digest !== hash(choices)) throw new Error("This preview was already confirmed differently; create a new preview.");
  } else {
    const deviceFile = path.join(context.dir, "device.json");
    if (!fs.existsSync(deviceFile)) atomicJson(deviceFile, { id: randomUUID() });
    task = { ...prepared, owner, entries: selected, choices_digest: hash(choices),
      request_id: previewId, device_id: readJson(deviceFile).id,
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

export function localTasks(context) {
  const dir = path.join(context.dir, "tasks");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith(".json"))
    .map(name => ({ file: path.join(dir, name), task: readJson(path.join(dir, name)) })) : [];
}

export async function status(context, id) {
  await verifyDestination(context.config);
  const client = createClient(context.config);
  return id ? client.getImport(id, deadline(10000)) : client.listImports(deadline(10000));
}

function previousCheckpoint(context, remote, owner) {
  // Look up only the server-confirmed request. Never import a directory,
  // reauthorize a preview or automatically claim an old worker's queue.
  const root = path.dirname(context.dir);
  if (!fs.existsSync(root)) return null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name) || entry.name === context.fingerprint) continue;
    const dir = path.join(root, entry.name);
    const file = manifestPath({ dir }, "tasks", remote.request_id);
    if (!fs.existsSync(file) || fs.existsSync(path.join(dir, "worker.lock")) ||
        !fs.lstatSync(path.dirname(file)).isDirectory() || !fs.lstatSync(file).isFile()) continue;
    const task = readJson(file);
    if (task.owner !== owner || task.host !== context.host || task.fingerprint !== entry.name ||
        task.request_id !== remote.request_id || task.batch_id !== remote.id) continue;
    const target = manifestPath(context, "tasks", remote.request_id);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (fs.existsSync(target)) throw new Error("Another worker already restored this checkpoint.");
    fs.renameSync(file, target);
    return { file: target, task };
  }
  return null;
}

export async function resume(context, id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error("Invalid import ID.");
  const owner = historyOwner(context.config.url, await verifyDestination(context.config));
  const remote = await createClient(context.config).getImport(id, deadline(10000));
  if (remote.id !== id || !remote.request_id) throw new Error("Cannot verify the original import.");
  const found = localTasks(context).find(({ task }) => task.request_id === remote.request_id) ??
    previousCheckpoint(context, remote, owner);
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
