// Old offline scripts use adapters[host].syncHistory, .lockPersonal and
// .seal. Keep this facade out of the reader port and the live packages.
import { adapters as sources } from "#everos/history-inputs";
import { bindHistory, replayHistory } from "../core/history/import/replay.mjs";
import { lockPersonal as bindPersonal, seal } from "../core/memory/session.js";

export const adapters = Object.fromEntries(Object.entries(sources).map(([id, source]) => [id, {
  transcript: source.transcript,
  ...(source.preserveEngineSession ? { preserveEngineSession: true } : { currentSession: source.currentSession }),
  syncHistory: (...args) => replayHistory(source, ...args),
  lockPersonal: source.preserveEngineSession ? (...args) => bindHistory(source, ...args) : bindPersonal,
  seal,
}]));

export const { syncHistory, lockPersonal } = adapters.hermes;
export { seal };
