import fs from "node:fs";

export function appendJsonl(file, entry) {
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

export function userLine(uuid, promptId, text, tsMs) {
  return {
    type: "user",
    uuid,
    promptId,
    promptSource: "user",
    timestamp: new Date(tsMs).toISOString(),
    message: { role: "user", content: text },
  };
}

export function assistantLine(uuid, promptId, text, tsMs) {
  return {
    type: "assistant",
    uuid,
    ...(promptId ? { promptId } : {}),
    requestId: `req-${uuid}`,
    timestamp: new Date(tsMs).toISOString(),
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

export function compactBoundary(uuid, tsMs) {
  return {
    type: "system",
    subtype: "compact_boundary",
    uuid,
    timestamp: new Date(tsMs).toISOString(),
  };
}

export function amItem(id, type, route, content, extra = {}) {
  return {
    id,
    type,
    content,
    ...(extra.version !== undefined ? { version: extra.version } : {}),
    source: { at: "2026-12-09T10:00:00Z", ...(extra.source ?? {}) },
    why: { route, rank: extra.rank ?? 1 },
    ...(extra.evidence ? { evidence: extra.evidence } : {}),
  };
}
