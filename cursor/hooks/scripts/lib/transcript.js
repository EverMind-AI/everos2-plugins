import fs from "node:fs/promises";
import { parseCommand } from "./commands.js";
import { extractText, parseTimestampMs, stripInjectedEverosContext, toEverosTurnMessages } from "./generic-turn.js";

function extractCursorUserQuery(content) {
  const text = extractText(content);
  const match = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  return (match ? match[1] : text.replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, "")).trim();
}

/**
 * Parse a real Cursor `agent-transcripts/*.jsonl` file into EverOS messages.
 * Real Cursor writes `{"role":"user"|"assistant","message":{"content":[...]}}`
 * (with `<timestamp>` / `<user_query>` wrappers on user turns and `tool_use`
 * blocks inside assistant `content[]`), plus compact `{ role, content }` lines.
 */
async function readRawMessages(transcriptPath) {
  if (!transcriptPath) return { raw: [], baseTs: undefined };
  let text;
  let baseTs;
  try {
    const [rawText, stat] = await Promise.all([
      fs.readFile(transcriptPath, "utf8"),
      fs.stat(transcriptPath),
    ]);
    text = rawText;
    baseTs = parseTimestampMs(stat.birthtimeMs) ?? parseTimestampMs(stat.mtimeMs);
  } catch {
    return { raw: [], baseTs: undefined };
  }
  const raw = [];
  let lineIdx = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    lineIdx += 1;
    try {
      const obj = JSON.parse(line);
      const msg = obj.message && typeof obj.message === "object" ? obj.message : obj;
      const role = obj.role ?? msg.role;
      if (!role) continue;
      const rawContent = msg.content ?? obj.content ?? msg.text ?? obj.text ?? "";
      const content = String(role).toLowerCase() === "user" ? extractCursorUserQuery(rawContent) : rawContent;
      raw.push({
        role,
        content,
        id: obj.id ?? obj.uuid ?? msg.id ?? `cursor_l${lineIdx}`,
        ts: parseTimestampMs(obj.timestamp ?? msg.timestamp),
        toolCalls: msg.tool_calls ?? msg.toolCalls ?? obj.tool_calls ?? obj.toolCalls,
        toolCallId: msg.tool_call_id ?? msg.toolCallId ?? obj.tool_call_id ?? obj.toolCallId,
      });
    } catch {
      // skip malformed line
    }
  }
  return { raw, baseTs };
}

export async function readAllMessages(transcriptPath, { userId = "user", agentId = "cursor" } = {}) {
  const { raw, baseTs } = await readRawMessages(transcriptPath);
  if (!raw.length) return [];
  return toEverosTurnMessages(raw, { userId, agentId, turnKey: "cursor-history", baseTs });
}

export async function readLatestTurn(transcriptPath, fallback, { userId = "user", agentId = "cursor", turnKey = "cursor" } = {}) {
  const { raw, baseTs } = await readRawMessages(transcriptPath);
  if (raw.length) {
    let start = raw.length - 1;
    while (start >= 0 && String(raw[start]?.role ?? "").toLowerCase() !== "user") start--;
    if (start >= 0) {
      const latestPrompt = stripInjectedEverosContext(extractText(raw[start].content));
      if (parseCommand(latestPrompt)) return [];
    }
    // Map the full transcript identically to readAllMessages so synthesized
    // timestamps and message_ids match 100% on subsequent /everos:sync replays.
    const all = toEverosTurnMessages(raw, { userId, agentId, turnKey: "cursor-history", baseTs });
    if (!all.length) return [];
    let mappedStart = all.length - 1;
    while (mappedStart > 0 && all[mappedStart].role !== "user") mappedStart--;
    return all.slice(mappedStart);
  }
  const synthetic = [];
  if (fallback?.prompt) {
    if (parseCommand(stripInjectedEverosContext(extractText(fallback.prompt)))) return [];
    synthetic.push({ role: "user", content: fallback.prompt, id: fallback.promptId, ts: fallback.ts });
  }
  if (fallback?.response) synthetic.push({ role: "assistant", content: fallback.response, id: fallback.responseId });
  return toEverosTurnMessages(synthetic, { userId, agentId, turnKey, baseTs: fallback?.ts });
}
