import crypto from "node:crypto";
import { loadConfig } from "./config.js";
import { SYNC_DEADLINE_MS } from "./constants.js";
import { deadline, EverosError } from "./everos.js";
import { parseTimestampMs, stableMessageId } from "./generic-turn.js";
import { connectionKey, readStateDetail, sessionIdFor } from "./state.js";

function canonicalize(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
}

/** Old capture IDs encode the complete raw agent_end array, not one user turn.
 * Match that exact array (including system/tool messages and usage fields), then
 * preserve the uploaded ID and timestamp. Text equality cannot establish identity:
 * repeated turns are legitimate and the engine may redact stored text.
 */
export function legacyAliases(sessionId, entries, remote) {
  const groups = new Map();
  const prefix = `${sessionId}:`;
  for (const row of remote) {
    if (!row.message_id?.startsWith(prefix)) continue;
    const match = /^(\d{13,}):([a-f0-9]{32}):(\d+)$/.exec(row.message_id.slice(prefix.length));
    if (!match) continue;
    const [, anchor, signature, index] = match;
    const key = `${anchor}:${signature}`;
    if (!groups.has(key)) groups.set(key, { anchor: Number(anchor), signature, rows: [] });
    groups.get(key).rows.push({ ...row, index: Number(index) });
  }
  const messages = entries.filter((entry) => entry.type === "message");
  const encoded = messages.map((entry) => JSON.stringify(canonicalize(entry.message)));
  const starts = new Map();
  messages.forEach((entry, index) => {
    const ts = parseTimestampMs(entry.message.ts ?? entry.message.timestamp);
    if (!starts.has(ts)) starts.set(ts, []);
    starts.get(ts).push(index);
  });
  const aliases = new Map();
  let examined = 0;
  for (const group of groups.values()) {
    let found = null;
    for (const start of starts.get(group.anchor) ?? []) {
      const hash = crypto.createHash("sha256").update("[");
      // Once the exact raw array is known, same-anchor candidates must have its
      // length. This also checks overlapping identical arrays for ambiguity.
      const limit = found ? Math.min(start + found.length, messages.length) : messages.length;
      for (let end = start; end < limit; end += 1) {
        if (++examined > messages.length * 4 + remote.length) {
          throw new Error("Pi historical upload cannot be matched within the history budget; sync was not sent");
        }
        hash.update((end === start ? "" : ",") + encoded[end]);
        if (hash.copy().update("]").digest("hex").slice(0, 32) !== group.signature) continue;
        if (found) throw new Error("Pi historical upload matches more than one local run; sync was not sent");
        found = messages.slice(start, end + 1);
        break;
      }
    }
    if (!found) throw new Error("Pi historical upload cannot be matched to this branch; sync was not sent");
    for (const row of group.rows) {
      const entry = found[row.index];
      const expected = entry && stableMessageId("pi", entry.message.id || `${sessionId}:${group.anchor}:${group.signature}:${row.index}`);
      if (!entry || expected !== row.message_id || !Number.isSafeInteger(row.timestamp)) {
        throw new Error("Pi historical upload identity is invalid; sync was not sent");
      }
      const prior = aliases.get(entry.id);
      if (prior && prior.message_id !== row.message_id) throw new Error("Pi historical upload identity is ambiguous; sync was not sent");
      aliases.set(entry.id, { message_id: row.message_id, timestamp: row.timestamp });
    }
  }
  return aliases;
}

/** Called only by an explicit human sync, including when that sync starts off.
 * No recall/capture/on path reads remote history. Every page observes the same
 * privacy generation and connection; a concurrent off cancels before any upload.
 */
export async function readLegacyAliases(config, sessionId, entries) {
  const initial = readStateDetail(config.dataDir, sessionId);
  const connKey = connectionKey(config);
  const guard = () => {
    const current = readStateDetail(config.dataDir, sessionId);
    if (!initial.ok || !current.ok || (current.state.privacyGen ?? 0) !== (initial.state.privacyGen ?? 0)
      || connectionKey(loadConfig()) !== connKey) {
      throw new Error("Pi sync cancelled because privacy settings or connection changed");
    }
  };
  const id = (!initial.state.connKey || initial.state.connKey === connKey) && initial.state.engineSessionId
    ? initial.state.engineSessionId : sessionIdFor(sessionId);
  const signal = deadline(SYNC_DEADLINE_MS);
  const remote = [];
  let from = 1;
  while (from <= 100_000) {
    guard();
    const response = await (config.fetchImpl ?? fetch)(`${config.url}/api/v3/sessions/${encodeURIComponent(id)}/messages?from=${from}&limit=1000`, {
      headers: { authorization: `Bearer ${config.key}` }, signal,
    });
    guard();
    if (from === 1 && (response.status === 404 || response.status === 410)) return new Map();
    const body = await response.json();
    guard();
    if (!response.ok) throw new EverosError(response.status, body?.error?.code, body?.error?.message ?? "Cannot read original session messages");
    const page = body?.data?.turns;
    if (body?.data?.session_id !== id || !Array.isArray(page) || page.length > 1000) {
      throw new Error("Pi sync received an invalid original-message page");
    }
    let previous = from - 1;
    for (const row of page) {
      if (!Number.isSafeInteger(row.seq) || row.seq <= previous || row.seq > 100_000) {
        throw new Error("Pi sync received an invalid original-message position");
      }
      previous = row.seq;
    }
    remote.push(...page);
    // MAX_SEQ is the engine's hard session limit, not a truncated client budget.
    if (page.length < 1000 || previous === 100_000) break;
    from = previous + 1;
  }
  guard();
  return legacyAliases(sessionId, entries, remote);
}
