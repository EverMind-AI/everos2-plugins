// A client can be passed to another service adapter without exporting its
// transport to the caller. Never mutate the original standalone client.
import { identityResult, ownApplications, recordingDecision, scopeResult } from "./results.js";

const requests = new WeakMap();
const operations = [
  "linkDir", "server",
  "status", "openSession", "getSession", "getProject", "add", "consolidate",
  "getTask", "createImport", "getImport", "listImports", "updateImport", "reportActivity", "endActivity",
  "navigation", "search", "listMemories", "getProfile", "putDocument",
  "selfEvoPolicy", "selfEvoCandidates", "selfEvoHarness", "selfEvoStats",
];

export function memoryOperations(client) {
  const view = Object.fromEntries(operations.map(name => [name, client[name]]));
  view.identity = async signal => identityResult(await client.identity(signal));
  view.me = async (signal, options) => identityResult(await client.me(signal, options));
  view.listJoinRequests = async signal => ownApplications(await client.listJoinRequests(signal));
  view.assistantScope = async signal => scopeResult(await client.assistantScope(signal));
  view.changeRecording = async (update, signal) => scopeResult(await client.changeRecording(update, signal));
  view.recordingCheck = async (hashes, signal) => recordingDecision(await client.recordingCheck(hashes, signal));
  requests.set(view, client.workspace);
  return Object.freeze(view);
}

export function workspaceRequest(client, ...args) {
  const send = requests.get(client);
  // Standalone callers may still supply an original v3 client.
  return send ? send(...args) : client.workspace(...args);
}
