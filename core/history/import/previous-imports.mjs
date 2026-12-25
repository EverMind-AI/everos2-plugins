/** Owner-scoped preview hints. Only registration can exclude a concurrent
 * writer. Never return other projects' batches, session IDs or source keys. */
import { deadline } from "#everos/memory-client";

export async function previousImports(client, firstPage, project) {
  const bySource = new Map(), bySession = new Map(), seen = new Set();
  const related = new Map();
  let offset = 0, page = firstPage;
  for (;;) {
    if (!Array.isArray(page?.items)) throw new Error("Cannot check earlier imports.");
    const previousSize = seen.size;
    for (const summary of page.items) {
      if (seen.has(summary.id)) continue;
      seen.add(summary.id);
      // Completed uploads have their destination recorded on the session.
      if (!["uploading", "offline", "failed"].includes(summary.state)) continue;
      const batch = await client.getImport(summary.id, deadline(10000));
      if (batch?.id !== summary.id || !Array.isArray(batch.sessions)) {
        throw new Error("Cannot verify an earlier import. Check its status.");
      }
      for (const row of batch.sessions) {
        const finished = row.upload_state === "uploaded" && row.extraction_state !== "failed";
        const entry = {
          id: batch.id, project: row.project_id, state: batch.state, finished,
          action: batch.resume_available !== false && (batch.state === "offline" ||
            row.upload_state === "failed" || row.extraction_state === "failed") ? "resume" : "status",
        };
        // List order is newest first. A pending entry takes precedence over
        // an older upload, including batches created by legacy clients.
        for (const [map, key] of [[bySource, row.source_key], [bySession, row.session_id]]) {
          if (key && (!map.has(key) || map.get(key).finished)) map.set(key, entry);
        }
      }
    }
    offset += page.items.length;
    if (page.total == null || offset >= page.total) break;
    if (seen.size === previousSize) throw new Error("Cannot verify all earlier imports. Preview again.");
    page = await client.listImports(deadline(10000), offset);
  }
  return {
    skip(source, session) {
      const entry = bySession.get(session) ?? bySource.get(source);
      if (!entry) return false;
      if (entry.project === project && !entry.finished) {
        const { id, state, action } = entry;
        const group = related.get(id) ?? { id, state, action, count: 0 };
        if (action === "resume") group.action = action;
        group.count++;
        related.set(id, group);
      }
      return true;
    },
    summary: () => [...seen].filter(id => related.has(id)).map(id => related.get(id)),
  };
}
