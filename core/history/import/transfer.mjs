/** Replay an approved, unchanged snapshot through the same writer as the live sync command. */
import { bindHistory, replayHistory } from "./replay.mjs";
import { seal } from "../../memory/session.js";
import { readControl, writeControl } from "#everos/history-fields";
import { adapters } from "#everos/history-inputs";
import { sourceState, readSnapshot } from "#everos/history-readers";
import { importClient, historyClient } from "#everos/history-api";
import { loadConfig } from "#everos/configuration";
import { sameIdentity, verifiedProjects } from "../../connection/connection-policy.js";
import { deadline, describeError } from "#everos/memory-client";
import { applyConnectionScope, connectionKey, readStateDetail } from "#everos/session-store";
export { readSnapshot };

/** Check the connection once before starting a potentially long batch. */
export async function verifyDestination(config, { anchors = false } = {}) {
  const client = historyClient(config);
  const me = await client.me(deadline(10000), { anchors }).catch(error => {
    throw new Error("Could not verify your EverOS identity. " + describeError(error));
  });
  if (!sameIdentity(config, me)) {
    throw new Error("The engine did not confirm this profile's personal identity. Check your connection.");
  }
  if (!verifiedProjects(me)) throw new Error("Could not verify project access. Check the connection before importing.");
  if (anchors && me.projects.some(project => !Array.isArray(project.anchors))) {
    throw new Error("Cannot distinguish personal and project work without project anchors.");
  }
  return me;
}

export function localState(item, config, { allowProject = false, sourceRoots } = {}) {
  const { id } = item;
  const { control, dirs, explicit, blocked } = sourceState(item, config, allowProject, sourceRoots);
  if (blocked) return { blocked };
  const bound = control.bound;
  const lineage = Array.isArray(control.lineage) && control.lineage.length ? control.lineage : [id];
  const descendants = Array.isArray(control.descendants) ? control.descendants : [];
  const lineageSet = new Set(lineage);
  const chain = new Set([...lineage, ...descendants]);
  if (control.alternateId) chain.add(control.alternateId);
  const key = connectionKey(config);
  let chosen;
  let chainJsPersonal = Boolean(control.personal);
  for (const dataDir of new Set(dirs)) {
    for (const sid of chain) {
      const detail = readStateDetail(dataDir, sid);
      if (!detail.ok) return { blocked: "unreadable privacy state" };
      if (detail.missing) continue;
      if (sid === control.alternateId) return { blocked: "Session has a previous local binding" };
      if ((detail.state.connKey && detail.state.connKey !== key) ||
          Object.keys(detail.state.savedConnections ?? {}).length ||
          Object.values(detail.state.turnAuth ?? {}).some(turn => turn.connKey && turn.connKey !== key)) {
        return { blocked: "session belongs to another connection or spans connections" };
      }
      const { state } = applyConnectionScope(detail.state, key);
      // Some offline formats cannot recover stable IDs for previously captured turns.
      if (control.noLiveReplay && (Object.keys(state.turnAuth ?? {}).length ||
          (state.destination === "auto" && (state.wrote || state.hasEngineTurns)))) {
        return { blocked: "Session already handled by a live hook" };
      }
      if (control.checkRestrictedTurns && Object.values(state.turnAuth ?? {}).some(turn => turn.denied)) {
        return { blocked: "Session contains restricted turns" };
      }
      if (!state.upload || state.hadOffGap || state.protectHistory || state.targetPaused || state.autoPaused) return { blocked: "upload off or private interval" };
      if (!allowProject && lineageSet.has(sid) && [state, detail.state].some(s => s.destination === "project" || s.boundProject || s.project || s.initialProject)) {
        return { blocked: "project session" };
      }
      if (sid !== id) {
        if ([state, detail.state].some(s => s.destination === "personal" || s.initialProject === null || s.project === null)) chainJsPersonal = true;
        continue;
      }
      if (!chosen && (!explicit || explicit === dataDir)) chosen = { dataDir, state };
    }
  }
  const resolved = chosen ?? { dataDir: dirs[0], state: {} };
  let mergedState = resolved.state;
  const jsProject = !!mergedState.initialProject || mergedState.destination === "project" || Boolean(mergedState.boundProject) || Boolean(mergedState.project);
  if (chainJsPersonal) {
    if (jsProject || bound?.destination === "project") {
      return { blocked: "conflicting session destination" };
    }
    mergedState = { ...mergedState, destination: "personal" };
  }
  if (bound) {
    if (bound.destination === "personal") {
      if (jsProject) return { blocked: "conflicting session destination" };
      mergedState = { ...mergedState, ...bound };
    } else if (bound.destination === "project") {
      if (mergedState.destination === "personal" || mergedState.project === null ||
          (mergedState.initialProject !== undefined && mergedState.initialProject !== bound.boundProject.id)) return { blocked: "conflicting session destination" };
      if (!mergedState.destination || mergedState.destination === "auto") {
        mergedState = { ...mergedState, ...bound };
      }
    } else if (bound.engineSessionId && !mergedState.engineSessionId) {
      mergedState = { ...mergedState, engineSessionId: bound.engineSessionId };
    }
  }
  return {
    ...resolved,
    state: mergedState,
    ...writeControl(control),
  };
}

export async function transfer(item, workspace, config, {sourceRoots,active:current} = {}) {
  const { host, id } = item;
  const adapter = adapters[host];
  if (!adapter) throw new Error(`Unsupported host: ${host}`);
  const { transcript } = adapter;
  const local = localState(item, config, {sourceRoots});
  const { dataDir, state, blocked } = local;
  const { controlStamp, aliases } = readControl(local);
  if (blocked) return { skipped: blocked };
  const scan = await readSnapshot(item, workspace, transcript);
  if (!scan) return { skipped: "transcript contains an off command" };
  if (!scan.events.some(e => e.kind === "segment")) return { skipped: "no conversational turns" };

  // A long CLI import has no hook deadline. Bound each request and put
  // extraction behind interactive writes in the engine's queue.
  const active = { ...config, dataDir };
  let failure;
  const client = importClient(active, {
    beforeRequest() {
      if (current && !current()) throw new Error("Connection changed");
      const latest = localState(item, active, {sourceRoots});
      if (latest.blocked || latest.dataDir !== dataDir ||
          (readControl(latest).controlStamp ?? null) !== (controlStamp ?? null)) {
        throw new Error("Upload state changed");
      }
    },
    onFailure: reason => { failure = reason; },
  });
  const generation = state.privacyGen ?? 0;
  const debug = () => {};
  try {
    const lockConfig = adapter.preserveEngineSession && state.engineSessionId
      ? { ...active, engineSessionId: state.engineSessionId }
      : active;
    const refused = await bindHistory(adapter, client, id, lockConfig, undefined, generation);
    if (refused) return { skipped: refused };
    let sent;
    const result = await replayHistory(adapter, client, id, { cwd: item.cwd, transcript_path: item.file }, {
      config: active, debug, snapshot: scan, ...writeControl({ aliases }), onSynced: n => { sent = n; },
    }, undefined, generation + 1, null);
    if (sent === 0) return { skipped: "no messages to sync" };
    if (!sent) throw new Error(failure ? result + " (" + failure + ")" : result);
    const latest = readStateDetail(dataDir, id);
    if (!latest.ok || !latest.state.upload || latest.state.privacyGen !== generation + 1 ||
      latest.state.connKey !== connectionKey(active) || latest.state.destination !== "personal") {
      throw new Error("Session changed before closing. Retry the sync.");
    }
    if (!await seal(client, { hostSessionId: id, dataDir, debug })) {
      throw new Error("Could not confirm session closure. Retry the sync.");
    }
    return { sent };
  } catch (error) {
    throw new Error(describeError(error));
  }
}

export { loadConfig };
