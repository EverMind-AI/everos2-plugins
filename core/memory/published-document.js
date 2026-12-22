// Publishing a document is a separate channel from automatic turn uploads.
// Check before reading, before resolving the destination, and on every retry.
import { isConnected } from "#everos/configuration";
import { createClient, deadline } from "#everos/memory-client";
import { serviceFailure } from "#everos/errors";
import { connectionKey, ensureConnectionScope, readStateDetail } from "#everos/session-store";
import { ARTIFACT_DEADLINE_MS, ARTIFACT_RETRY_DELAY_MS } from "../../ports/constants.js";
import { captureEnabled } from "./session-policy.js";
import { sessionProject } from "./session.js";

export async function savePublishedDocument({ config, debug, sessionId, cwd, readPage }) {
  if (!sessionId || !isConnected(config)) return;
  const current = () => readStateDetail(config.dataDir, sessionId);
  const initial = current();
  if (!captureEnabled(initial) || initial.state.destination === "personal") return;
  if (!ensureConnectionScope(config.dataDir, sessionId, config).ok) return;
  const key = connectionKey(config);
  const permitted = () => {
    const detail = current();
    return captureEnabled(detail) && detail.state.destination !== "personal" &&
      !detail.state.targetPaused && (detail.state.privacyGen ?? 0) === (initial.state.privacyGen ?? 0) &&
      (!key || !detail.state.connKey || detail.state.connKey === key) && config.isCurrent?.() !== false;
  };
  if (!permitted()) return;
  const page = await readPage();
  if (!page || !permitted()) return;
  const client = createClient(config);
  const signal = deadline(ARTIFACT_DEADLINE_MS);
  const project = await sessionProject(client, { hostSessionId: sessionId, dataDir: config.dataDir,
    cwd, memory: config.memory, signal, debug });
  if (project === undefined) return;
  const upload = { ...page, fields: { ...page.fields, project_id: project ?? undefined } };
  while (!signal.aborted && permitted()) {
    try {
      await client.putDocument(upload, signal);
      return { project };
    } catch (error) {
      if (serviceFailure(error) !== "conflict") throw error;
      await new Promise(resolve => setTimeout(resolve, ARTIFACT_RETRY_DELAY_MS));
    }
  }
}
