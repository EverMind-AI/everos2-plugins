/** Deliver only previously approved snapshots. Revalidate ownership on every resume. */
import { replayHistory } from "./replay.mjs";
import { sealDetail } from "../../memory/session.js";
import { readControl, writeControl } from "#everos/history-fields";
import { randomUUID } from "node:crypto";
import { importClient } from "#everos/history-api";
import { serviceFailure } from "#everos/errors";
import { adapters } from "#everos/history-inputs";
import { activityMtime, stamp } from "#everos/history-catalog";
import { createClient, deadline, describeError } from "#everos/memory-client";
import { applyConnectionScope, connectionKey, mutateState, readStateDetail, sessionIdFor } from "#everos/session-store";
import { atomicJson } from "#everos/history-store";
import { belongsToProject, checkSelection, inReview, projectWorkspace } from "./project-scope.mjs";
import { requireConfirmedScope, hash, taskContext } from "./tasks.mjs";
import { localState, readSnapshot, verifyDestination } from "./transfer.mjs";
import { personalDirectory, validPersonalEntry } from "./personal.mjs";
import { historyOwner } from "../history-owner.js";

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

export async function uploadTask(context, file, task, lifetime) {
  requireConfirmedScope(task);
  const me = await verifyDestination(context.config);
  const owner = historyOwner(context.config.url, me);
  if (task.host !== context.host || task.fingerprint !== context.fingerprint ||
      (task.owner && task.owner !== owner)) throw new Error("The verified import destination changed.");
  const personal = task.personal;
  if (personal) {
    if (!context.config.subject || context.config.envKey || !context.config.isCurrent() || task.owner !== owner ||
        task.invitation || !task.entries.every(item => validPersonalEntry(item, task.host))) {
      throw new Error("Invalid personal history scope.");
    }
    if (!task.batch_id) throw new Error("The import was not registered.");
  }
  const client = createClient(context.config);
  const workspace=task.invitation?.roots?.map(r=>r.dir) ?? task.workspace;
  const recheck=identity=>projectWorkspace(context,identity,client,
    task.invitation.project,task.invitation.scope,workspace,task.invitation.revision);
  let checked=task.invitation && await recheck(me);
  let stopped;
  let chain = Promise.resolve();
  const save = () => atomicJson(file, task);
  const send = (action, fields = {}) => {
    const next = chain.then(async () => {
      if (stopped) throw stopped;
      if (personal && !context.config.isCurrent()) throw new Error("Personal account changed.");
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
    } catch (error) { if (serviceFailure(error) !== "conflict") throw error; }
    delete task.pending_report; save();
  }
  const current = await client.getImport(task.batch_id, deadline(10000));
  if (personal && (current.days !== task.days || current.sessions.length !== task.entries.length)) {
    throw new Error("Cannot verify the personal history batch.");
  }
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
      const registered = remote.sessions.find(s => s.source_key === item.source_key);
      if (registered?.upload_state === "uploaded") {
        delete item.error;
        continue;
      }
      try {
        let eligible;
        if (personal) {
          const identity = await verifyDestination(context.config, { anchors: true });
          eligible = personalDirectory(context.config, identity, personal);
          if (!context.config.isCurrent() || historyOwner(context.config.url, identity) !== owner ||
              !eligible(item.cwd) || item.id === context.currentSession || stamp(item) !== item.stamp ||
              registered?.session_id !== item.session_id || !validPersonalEntry(registered, task.host)) {
            throw new Error("Personal history source or destination changed.");
          }
        }
        if (checked) {
          checkSelection(task, item, item.project_id);
          if (checked.roots) {
            checked=await recheck(await verifyDestination(context.config));
            await checked.checkDirectories(item.review_dirs);
          }
          if (registered?.session_id !== item.session_id || registered.project_id !== item.project_id) {
            throw new Error("Registered session no longer matches the confirmed project.");
          }
        }
        const check = () => {
          if ((personal && !context.config.isCurrent()) || taskContext(context.host).fingerprint !== context.fingerprint) throw new Error("Plugin connection changed.");
          const local = localState(item, context.config, { allowProject: !personal, sourceRoots: context.sourceRoots });
          if (local.blocked || local.dataDir !== item.dataDir) throw new Error("Session privacy state changed.");
          if ((readControl(local).controlStamp ?? null) !== (readControl(item).controlStamp ?? null)) {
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
        if (checked && (!belongsToProject(item, state, task.invitation.project, checked.lookup) ||
            stamp(item) !== item.stamp)) throw new Error("Project session changed; preview again.");
        const snapshotItem = { ...item, stamp: stamp(item) };
        const scan = await readSnapshot(snapshotItem, personal ? item.cwd : workspace, adapters[item.host].transcript,
          checked ? cwd => inReview(checked.lookup(cwd), task.invitation.project) : eligible);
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
        const writer = importClient(active, {
          lifetime,
          beforeRequest() {
            check();
            if (stopped || lifetime.aborted) throw stopped ?? new Error("Worker stopped.");
          },
          checkDestination(session) {
            if (session !== item.session_id) throw new Error("Frozen session identity changed.");
          },
          async onWritten(ids) {
            for (let i = 0; i < ids.length; i += 200) await send("confirm", { source_key: item.source_key, message_ids: ids.slice(i, i + 200) });
          },
        });
        let sent = 0;
        const result = await replayHistory(adapters[item.host], writer, item.id,
          { cwd: item.cwd, transcript_path: item.file }, {
            config: active, debug: () => {}, snapshot: scan, messageIds: item.message_ids,
            ...writeControl(readControl(item)),
            onPrepared(messages) {
              if (messages.some(m => hash(m) !== item.message_hashes[m.message_id])) throw new Error("Confirmed message content changed; preview this session again.");
            }, onSynced: n => { sent = n; },
          }, lifetime, generation, scan.verifyFirstId ? opened.last_seq : item.engineLastSeq);
        if (sent !== item.messages_total) throw new Error(result);
        if (stamp(item) !== snapshotItem.stamp) throw new Error("Session became active; resume after it becomes quiet.");
        check();
        const closed = await sealDetail(writer, {
          hostSessionId: item.id, dataDir: item.dataDir, signal: deadline(60000),
          stillCurrent: cur => cur.upload && !cur.targetPaused && (cur.privacyGen ?? 0) === generation &&
            cur.connKey === connectionKey(active) && cur.destination === item.destination &&
            (cur.engineSessionId ?? sessionIdFor(item.id)) === item.session_id,
        });
        if (!closed) throw new Error("Session changed before closing. Check the import and resume.");
        await send("seal", { source_key: item.source_key, task_id: closed.task_id ?? null });
        delete item.error;
      } catch (error) {
        if (stopped || lifetime.aborted) throw error;
        await send("fail", { source_key: item.source_key, error: { code: "upload_failed", message: "Resume from the initiating device after resolving the source or connection issue." } });
        item.error = describeError(error).slice(0, 240); save();
      }
    }
    delete task.error;
    task.state = "uploaded"; save();
  } finally { clearInterval(heartbeat); await chain; }
}
