import fs from "node:fs/promises";
import { parseCommand } from "./commands.js";
import { extractText, parseTimestampMs, stripInjectedEverosContext, toEverosTurnMessages } from "./generic-turn.js";

function extractAgyUserRequest(rawText) {
  const text = String(rawText ?? "");
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (match ? match[1] : text).trim();
}

/**
 * Parse Antigravity's real `transcript.jsonl` into EverOS messages.
 *
 * Real `agy` writes one JSON record per step:
 * - `type: "USER_INPUT"` with `content: "<USER_REQUEST>...</USER_REQUEST>..."` and `created_at`
 * - `type: "PLANNER_RESPONSE"` with `content`, optional `tool_calls: [{ id?, name, args }]`, `created_at`
 * - `type: "GENERIC"` (`source: "MODEL"`) for tool results following `PLANNER_RESPONSE` tool calls
 * - `type: "SYSTEM_MESSAGE"` for hook-injected context (skipped)
 *
 * Also retains compatibility with compact `{ role, content }` and protojson
 * `{ userInput, plannerResponse }` records.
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
  const pendingToolCallIds = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const ts = parseTimestampMs(obj.created_at ?? obj.timestamp);
      const stepId = obj.step_index !== undefined ? `step_${obj.step_index}` : (obj.id ?? obj.stepId);

      if (obj.type === "SYSTEM_MESSAGE") continue;

      if (obj.type === "USER_INPUT") {
        pendingToolCallIds.length = 0;
        const prompt = extractAgyUserRequest(obj.content);
        if (prompt) raw.push({ role: "user", content: prompt, id: stepId, ts });
        continue;
      }

      if (obj.type === "PLANNER_RESPONSE") {
        const calls = Array.isArray(obj.tool_calls)
          ? obj.tool_calls
              .filter((tc) => tc && tc.name)
              .map((tc, idx) => {
                const callId = String(tc.id ?? `${stepId ?? "step"}_tc_${idx}`);
                pendingToolCallIds.push(callId);
                return {
                  id: callId,
                  name: tc.name,
                  arguments: tc.args ?? tc.arguments ?? {},
                };
              })
          : [];
        const content = typeof obj.content === "string" ? obj.content : "";
        if (content.trim() || calls.length) {
          raw.push({ role: "assistant", content, id: stepId, ts, toolCalls: calls });
        }
        continue;
      }

      if (obj.type === "GENERIC") {
        if (pendingToolCallIds.length && typeof obj.content === "string" && obj.content.trim()) {
          const toolCallId = pendingToolCallIds.shift();
          raw.push({ role: "tool", content: obj.content, toolCallId, id: stepId, ts });
        }
        continue;
      }

      if (obj.role && obj.content !== undefined) {
        raw.push({
          role: obj.role,
          content: obj.content,
          id: stepId,
          ts,
          toolCalls: obj.tool_calls ?? obj.toolCalls,
          toolCallId: obj.tool_call_id ?? obj.toolCallId,
        });
        continue;
      }
      if (obj.userInput?.userResponse || obj.userMessage) {
        raw.push({
          role: "user",
          content: obj.userInput?.userResponse ?? obj.userMessage,
          id: stepId,
          ts,
        });
        continue;
      }
      if (obj.plannerResponse?.response || obj.plannerResponse?.modifiedResponse) {
        raw.push({
          role: "assistant",
          content: obj.plannerResponse.modifiedResponse ?? obj.plannerResponse.response,
          id: stepId,
          ts,
        });
      }
    } catch {
      // skip malformed line
    }
  }
  return { raw, baseTs };
}

export async function readAllMessages(transcriptPath, { userId = "user", agentId = "antigravity" } = {}) {
  const { raw, baseTs } = await readRawMessages(transcriptPath);
  if (!raw.length) return [];
  return toEverosTurnMessages(raw, { userId, agentId, turnKey: "agy-history", baseTs });
}

export async function readLatestTurn(transcriptPath, fallback, { userId = "user", agentId = "antigravity", turnKey = "agy" } = {}) {
  const { raw, baseTs } = await readRawMessages(transcriptPath);
  if (raw.length) {
    // Locate the last raw user turn BEFORE filtering EverOS slash commands so a
    // `/everos:on` command's Stop hook never falls back to a prior private turn.
    let start = raw.length - 1;
    while (start >= 0 && String(raw[start]?.role ?? "").toLowerCase() !== "user") start--;
    if (start >= 0) {
      const latestPrompt = stripInjectedEverosContext(extractText(raw[start].content));
      if (parseCommand(latestPrompt)) return [];
    }
    // Map the full transcript identically to readAllMessages so synthesized
    // timestamps and message_ids match 100% on subsequent /everos:sync replays.
    const all = toEverosTurnMessages(raw, { userId, agentId, turnKey: "agy-history", baseTs });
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
