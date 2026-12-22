#!/usr/bin/env node
/** Plugin-callable commands and one bounded uploader process per connection. */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { briefs, previewDetails, reviewHistory, reviewPlan, reviewTitles } from "./review.mjs";
import { adapters } from "./adapters.mjs";
import { atomicJson, hash, localTasks, preview, readJson, resume, start, status, taskContext } from "./tasks.mjs";
import { localState, readSnapshot, verifyDestination } from "./transfer.mjs";
import { historyOwner } from "../../claude-code/hooks/scripts/lib/history-owner.js";
import { activityMtime, stamp } from "./catalog.mjs";
import { createClient, deadline, describeError } from "../../claude-code/hooks/scripts/lib/everos.js";
import { applyConnectionScope, connectionKey, mutateState, readStateDetail, sessionIdFor } from "../../claude-code/hooks/scripts/lib/state.js";

const script = fileURLToPath(import.meta.url);
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };

function acquire(context) {
  fs.mkdirSync(context.dir, { recursive: true, mode: 0o700 });
  const lock = path.join(context.dir, "worker.lock");
  const token = randomUUID();
  try {
    const fd = fs.openSync(lock, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token }));
    fs.closeSync(fd);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const before = fs.statSync(lock);
    let prior;
    try { prior = readJson(lock); } catch { /* do not reap a newly created empty lock */ }
    if (prior?.pid && alive(prior.pid)) return null;
    if (!prior?.pid && Date.now() - before.mtimeMs < 120000) return null;
    const after = fs.statSync(lock);
    if (before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) return null;
    fs.unlinkSync(lock);
    return acquire(context);
  }
  return () => {
    try { if (readJson(lock).token === token) fs.unlinkSync(lock); } catch { /* already released */ }
  };
}

export function launch(context) {
  const log = path.join(context.dir, "worker.log");
  fs.mkdirSync(context.dir, { recursive: true, mode: 0o700 });
  const fd = fs.openSync(log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [script, "run", "--host", context.host], {
      detached: true, stdio: ["ignore", "ignore", fd], env: process.env,
    });
    child.unref();
  } finally { fs.closeSync(fd); }
}

// Only after explicit resume of the same server batch, with the same owner.
// Retain privacy generations, paused turns and local transcript checkpoints.
function restoreBinding(context, item, previous) {
  if (!previous) return;
  const current = connectionKey(context.config);
  const detail = readStateDetail(item.dataDir, item.id);
  if (!detail.ok || !detail.state.connKey || detail.state.connKey === current) return;
  const saved = mutateState(item.dataDir, item.id, state => {
    if (!state.upload || state.hadOffGap || !state.connKey || hash(state.connKey) !== previous ||
        (state.privacyGen ?? 0) !== item.privacyGen || Object.keys(state.savedConnections ?? {}).length ||
        Object.values(state.turnAuth ?? {}).some(turn => turn.connKey && turn.connKey !== state.connKey)) return null;
    // Turn permissions are specific to their original credential. Preserve
    // denials and drop old grants instead of reauthorizing a queued live turn.
    const turnAuth = Object.fromEntries(Object.entries(state.turnAuth ?? {}).filter(([, turn]) => turn.denied)
      .map(([id, turn]) => [id, { ...turn, connKey: current }]));
    return { ...state, connKey: current, turnAuth };
  });
  if (!saved.ok || !saved.written) throw new Error("Session settings changed. Review this history again.");
}

async function uploadTask(context, file, task, lifetime) {
  const owner = historyOwner(context.config.url, await verifyDestination(context.config));
  if (task.host !== context.host || task.fingerprint !== context.fingerprint ||
      (task.owner && task.owner !== owner)) throw new Error("The verified import destination changed.");
  const client = createClient(context.config);
  let stopped;
  let chain = Promise.resolve();
  const save = () => atomicJson(file, task);
  const send = (action, fields = {}) => {
    const next = chain.then(async () => {
      if (stopped) throw stopped;
      const input = task.pending_report ?? {
        action, generation: task.generation, revision: task.revision + 1,
        worker_id: task.worker_id, report_id: randomUUID(), ...fields,
      };
      task.pending_report = input; save();
      const result = await client.updateImport(task.batch_id, input, deadline(60000));
      task.generation = result.ack.generation; task.revision = result.ack.revision;
      delete task.pending_report; save();
      return result;
    });
    chain = next.catch(error => { stopped = error; });
    return next;
  };
  const original = await client.getImport(task.batch_id, deadline(10000));
  if (original.id !== task.batch_id || original.request_id !== task.request_id) {
    throw new Error("The server did not confirm this import.");
  }
  // Recover a lost acknowledgement before claiming a new generation. A new
  // worker cannot overwrite the still-unacknowledged report's identity.
  if (task.pending_report) {
    try {
      const ack = await client.updateImport(task.batch_id, task.pending_report, deadline(60000));
      task.generation = ack.ack.generation; task.revision = ack.ack.revision;
    } catch (error) { if (error.status !== 409) throw error; }
    delete task.pending_report; save();
  }
  const current = await client.getImport(task.batch_id, deadline(10000));
  task.worker_id = randomUUID(); task.generation = current.generation; task.revision = 0;
  await send("claim", { revision: 0 });
  if (task.retry) {
    await send("retry", { retry_keys: current.sessions.filter(s => s.upload_state === "failed" || s.extraction_state === "failed").map(s => s.source_key) });
    delete task.retry; save();
  }
  task.state = "uploading"; save();
  const heartbeat = setInterval(() => { send("heartbeat").catch(error => { stopped = error; }); }, 30000);
  try {
    for (const item of task.entries) {
      if (lifetime.aborted) throw new Error("Worker lifetime ended; resume this import.");
      if (stopped) throw stopped;
      const remote = await client.getImport(task.batch_id, deadline(10000));
      if (remote.sessions.find(s => s.source_key === item.source_key)?.upload_state === "uploaded") continue;
      try {
        const check = () => {
          if (taskContext(context.host).fingerprint !== context.fingerprint) throw new Error("Plugin connection changed.");
          const local = localState(item, context.config, { allowProject: true, sourceRoots: context.sourceRoots });
          if (local.blocked || local.dataDir !== item.dataDir) throw new Error("Session privacy state changed.");
          if ((local.hermesControlStamp ?? null) !== (item.hermesControlStamp ?? null)) {
            throw new Error("Session upload switch changed; preview again.");
          }
          if (local.state.destination === "personal" && item.destination !== "personal") {
            throw new Error("Session destination changed; preview again.");
          }
          const gen = local.state.privacyGen ?? 0;
          if (item.bindingGeneration === gen && local.state.engineSessionId === item.session_id &&
              local.state.destination === item.destination &&
              (local.state.boundProject?.id ?? local.state.project?.id ?? null) === item.project_id) {
            item.privacyGen = gen; delete item.bindingGeneration; save();
          }
          if (gen !== item.privacyGen) throw new Error("Session upload switch changed; preview again.");
          return local.state;
        };
        if (Date.now() - activityMtime(item) < 10000) throw new Error("Session is still active; resume after it becomes quiet.");
        restoreBinding(context, item, task.previous_fingerprint);
        let state = check();
        const snapshotItem = { ...item, stamp: stamp(item) };
        const scan = await readSnapshot(snapshotItem, task.workspace, adapters[item.host].transcript);
        if (!scan) throw new Error("Session contains an off command.");
        const opened = await client.openSession({ id: item.session_id,
          project_id: item.project_id, agent: { name: item.host },
          ...(state.writeMode ? { mode: state.writeMode } : {}) }, deadline(60000));
        if (opened.project_id !== item.project_id || opened.id !== item.session_id) throw new Error("Session destination changed.");
        let generation = item.privacyGen;
        const diskState = applyConnectionScope(readStateDetail(item.dataDir, item.id).state, connectionKey(context.config)).state;
        const bound = diskState.destination === item.destination &&
          (diskState.boundProject?.id ?? diskState.project?.id ?? null) === item.project_id &&
          (diskState.engineSessionId ?? sessionIdFor(item.id)) === item.session_id;
        if (!bound) {
          item.bindingGeneration = generation + 1; save();
          const saved = mutateState(item.dataDir, item.id, cur => {
            if (!cur.upload || (cur.privacyGen ?? 0) !== generation) return null;
            const scoped = applyConnectionScope(cur, connectionKey(context.config)).state;
            return { ...scoped, destination: item.destination,
              boundProject: item.project_id ? { id: item.project_id, name: item.project_id } : undefined,
              project: item.project_id ? { id: item.project_id, name: item.project_id } : null,
              engineSessionId: item.session_id, personalConfirmed: false,
              privacyGen: generation + 1, connKey: connectionKey(context.config) };
          });
          if (!saved.ok || !saved.written) throw new Error("Could not save the confirmed destination.");
          state = saved.state;
          generation += 1; item.privacyGen = generation;
          delete item.bindingGeneration; save();
        }
        const saved = mutateState(item.dataDir, item.id, cur => {
          if (!cur.upload || (cur.privacyGen ?? 0) !== generation) return null;
          const scoped = applyConnectionScope(cur, connectionKey(context.config)).state;
          if (scoped.destination !== item.destination ||
              (scoped.boundProject?.id ?? scoped.project?.id ?? null) !== item.project_id ||
              (scoped.engineSessionId ?? sessionIdFor(item.id)) !== item.session_id) return null;
          return { ...scoped, personalConfirmed: item.destination === "personal" };
        });
        if (!saved.ok || !saved.written) throw new Error("Could not persist session authorization.");
        const active = { ...context.config, dataDir: item.dataDir };
        const writer = createClient({ ...active, async fetchImpl(url, options) {
          check();
          if (stopped || lifetime.aborted) throw stopped ?? new Error("Worker stopped.");
          const body = options.body ? JSON.parse(options.body) : null;
          if (url.endsWith("/memories/add")) {
            if (body.session_id !== item.session_id) throw new Error("Frozen session identity changed.");
            options.headers["X-Priority"] = "low";
          }
          const response = await fetch(url, { ...options, signal: AbortSignal.any([lifetime, deadline(60000)]), redirect: "error" });
          if (url.endsWith("/memories/add") && response.ok && body.messages?.length) {
            const ids = body.messages.map(m => m.message_id);
            for (let i = 0; i < ids.length; i += 200) await send("confirm", { source_key: item.source_key, message_ids: ids.slice(i, i + 200) });
          }
          return response;
        } });
        let sent = 0;
        const result = await adapters[item.host].syncHistory(writer, item.id,
          { cwd: item.cwd, transcript_path: item.file }, {
            config: active, debug: () => {}, snapshot: scan, messageIds: item.message_ids,
            hermesAliases: item.hermesAliases,
            onPrepared(messages) {
              if (messages.some(m => hash(m) !== item.message_hashes[m.message_id])) throw new Error("Confirmed message content changed; preview this session again.");
            }, onSynced: n => { sent = n; },
          }, lifetime, generation, item.engineLastSeq);
        if (sent !== item.messages_total) throw new Error(result);
        if (stamp(item) !== snapshotItem.stamp) throw new Error("Session became active; resume after it becomes quiet.");
        check();
        const closed = await writer.add({ session_id: item.session_id, messages: [], end_of_session: true }, deadline(60000));
        await send("seal", { source_key: item.source_key, task_id: closed.task_id ?? null });
      } catch (error) {
        if (stopped || lifetime.aborted) throw error;
        await send("fail", { source_key: item.source_key, error: { code: "upload_failed", message: "Resume from the initiating device after resolving the source or connection issue." } });
        item.error = describeError(error).slice(0, 240); save();
      }
    }
    task.state = "uploaded"; save();
  } finally { clearInterval(heartbeat); await chain; }
}

export async function run(context) {
  let release = acquire(context);
  if (!release) return;
  const controller = new AbortController();
  const cap = setTimeout(() => controller.abort(), 6 * 60 * 60 * 1000);
  const stop = () => { controller.abort(); release?.(); process.exit(143); };
  process.once("SIGTERM", stop); process.once("SIGINT", stop);
  try {
    while (!controller.signal.aborted) {
      const next = localTasks(context).find(({ task }) => ["queued", "uploading"].includes(task.state));
      if (!next) {
        release(); release = null;
        if (!localTasks(context).some(({ task }) => task.state === "queued")) break;
        release = acquire(context);
        if (!release) break;
        continue;
      }
      try { await uploadTask(context, next.file, next.task, controller.signal); }
      catch (error) {
        next.task.state = "interrupted";
        next.task.error = describeError(error).slice(0, 240);
        atomicJson(next.file, next.task);
      }
    }
  } finally {
    clearTimeout(cap); release?.();
    process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop);
  }
}

// A desktop may revoke the command's execution context as soon as its
// parent exits. Keep the uploader in that command and only run this batch.
async function submit(context, register) {
  if (context.host !== "workbuddy" && context.host !== "qwenwork") {
    const result = await register();
    if (result.id) launch(context);
    return result;
  }
  const release = acquire(context);
  if (!release) throw new Error("An import is already running. Check its progress before trying again.");
  try {
    const result = await register();
    if (!result.id) return result;
    const entry = localTasks(context).find(({ task }) => task.batch_id === result.id);
    if (!entry) throw new Error("No checkpoint for this import on this device.");
    const { file, task } = entry;
    if (["queued", "uploading"].includes(task.state)) {
      try {
        await uploadTask(context, file, task, AbortSignal.timeout(6 * 60 * 60 * 1000));
      } catch (error) {
        task.state = "interrupted";
        task.error = describeError(error).slice(0, 240);
        atomicJson(file, task);
        throw new Error("Upload interrupted. Check status and resume this batch from the initiating desktop.");
      }
    }
    const report = await status(context, result.id);
    if (report.id !== result.id || report.request_id !== task.request_id) {
      throw new Error("Unable to verify this import. Check status from the initiating desktop.");
    }
    return { id: report.id, request_id: report.request_id, state: report.state,
      upload: report.upload, extraction: report.extraction };
  } finally {
    release();
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    host: { type: "string" }, source: { type: "string" }, workspace: { type: "string" }, days: { type: "string" },
    plan: { type: "string" }, description: { type: "string" }, approved: { type: "boolean" }, project: { type: "string" }, preview: { type: "string" }, numbers: { type: "string" }, choices: { type: "string" }, id: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return { usage: "history.mjs preview|agent-preview|start|status|resume|details|briefs|review|review-plan|review-titles --host HOST; preview --workspace PATH --days N (1-7) [--source HOST]; agent-preview --workspace PATH --days N --approved [--source HOST]; details --preview ID [--numbers 1,2]; briefs --preview ID [--project ID]; review --choices FILE; review-plan --preview ID --project ID [--description TEXT]; review-titles --preview ID --project ID --plan ID --numbers 1,2 --approved; start --preview ID --choices FILE; status [--id ID]; resume --id ID", runtime: "Node.js 24+ supports all ten history sources (SQLite and Zstandard logs)." };
  if (values.source !== undefined && (!["preview", "agent-preview"].includes(positionals[0]) ||
      !Object.hasOwn(adapters, values.source))) throw new Error("Choose a supported --source for preview or agent-preview.");
  const context = taskContext(values.host);
  switch (positionals[0]) {
    case "agent-preview": return preview(context, values.workspace ?? process.cwd(), Number(values.days),
      { agentReview: true, approved: values.approved, source: values.source });
    case "preview": return preview(context, values.workspace ?? process.cwd(), Number(values.days), { source: values.source });
    case "details": return previewDetails(context, values.preview, values.numbers);
    case "briefs": return briefs(context, values.preview, values.project);
    case "review": return reviewHistory(context, values.choices);
    case "review-plan": return reviewPlan(context, values);
    case "review-titles": return reviewTitles(context, values);
    case "start": return submit(context, () => start(context, values.preview, readJson(values.choices)));
    case "status": return status(context, values.id);
    case "resume": return submit(context, () => resume(context, values.id));
    case "run": return run(context);
    default: throw new Error("Choose preview, agent-preview, details, briefs, review, review-plan, review-titles, start, status or resume.");
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) {
  main().then(result => { if (result !== undefined) console.log(JSON.stringify(result)); })
    .catch(error => { console.error(JSON.stringify({ error: describeError(error) })); process.exitCode = 1; });
}
