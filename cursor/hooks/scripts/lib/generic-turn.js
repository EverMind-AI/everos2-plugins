import { isSetupMessage, omitMemoryCleanupTurns } from "./credentials.js";
import crypto from "node:crypto";
import { parseCommand } from "./command-input.js";
import { MESSAGE_ID_MAX_LEN, TOOL_RESULT_MAX_CHARS } from "./constants.js";

const INJECTED_EVEROS_CONTEXT = /<everos_context\b[^>]*>[\s\S]*?<\/everos_context>/gi;
const INJECTED_EVEROS_BLOCK =
  /(?:<everos_(?:memory|team_rules|live_work|project_overview)\b[^>]*>[\s\S]*?<\/everos_(?:memory|team_rules|live_work|project_overview)>|\[EverOS command result — tell the user verbatim[^\]]*\][\s\S]*?(?=\n\n|$))/gi;
const INVITE_CODE_RE = /evr-inv-[a-z2-7]+/gi;
const API_KEY_RE = /\bevk_[A-Za-z0-9_-]{8,}\b/g;
const BARE_HEX_CODE_RE = /("code"\s*:\s*")([0-9a-f]{32})(")/gi;

export function redactInviteCodes(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(INVITE_CODE_RE, "[redacted-invite-code]")
    .replace(API_KEY_RE, "[redacted-api-key]")
    .replace(BARE_HEX_CODE_RE, "$1[redacted-invite-code]$3");
}

/** Strip plugin-injected EverOS context blocks from captured user messages. */
export function stripInjectedEverosContext(text) {
  return String(text ?? "")
    .replace(INJECTED_EVEROS_CONTEXT, "")
    .replace(INJECTED_EVEROS_BLOCK, "")
    .trim();
}

/** Parse epoch ms, epoch seconds, or ISO date string into valid epoch ms (>= 1e12). */
export function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value >= 1e12) return Math.trunc(value);
    if (value >= 1e9) return Math.trunc(value * 1000);
    return undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return parseTimestampMs(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed >= 1e12 ? Math.trunc(parsed) : undefined;
  }
  return undefined;
}

/** Extract plain text from a string or an array of content blocks (Anthropic/OpenAI/DSH/Pi/OpenCode). */
export function extractText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (block.trim()) parts.push(block.trim());
    } else if (block && typeof block === "object") {
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        parts.push(block.text.trim());
      } else if (block.type === "output_text" && typeof block.text === "string" && block.text.trim()) {
        parts.push(block.text.trim());
      } else if (block.type === "input_text" && typeof block.text === "string" && block.text.trim()) {
        parts.push(block.text.trim());
      } else if (typeof block.content === "string" && block.content.trim()) {
        parts.push(block.content.trim());
      }
    }
  }
  return parts.join("\n").trim();
}

export function truncateMiddle(text, maxChars = TOOL_RESULT_MAX_CHARS) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  const keep = Math.max(100, Math.floor((maxChars - 40) / 2));
  const cut = s.length - keep * 2;
  return `${s.slice(0, keep)}\n... [${cut} chars omitted] ...\n${s.slice(-keep)}`;
}

export function stableMessageId(prefix, seed) {
  const clean = redactInviteCodes(String(seed ?? "")).trim();
  if (clean && clean.length <= MESSAGE_ID_MAX_LEN && /^[A-Za-z0-9._:-]+$/.test(clean)) {
    return clean;
  }
  const digest = crypto.createHash("sha256").update(`${prefix}:${clean}`).digest("hex").slice(0, 32);
  return `${prefix}_${digest}`.slice(0, MESSAGE_ID_MAX_LEN);
}

/**
 * Convert an array of normalized turn messages `{ role, content, id?, ts?, toolCalls?, toolCallId? }`
 * into strict EverOS `/api/v3/memories/add` messages (`sender_id`, integer ms `timestamp`,
 * `message_id`, OpenAI-format `tool_calls`, and `tool_call_id` for tool messages).
 */
export function toEverosTurnMessages(rawMessages, { userId = "user", agentId = "agent", turnKey = "turn", baseTs, filterCleanup = true } = {}) {
  const out = [];
  const items = Array.isArray(rawMessages) ? rawMessages : [];
  let anchorTs = parseTimestampMs(baseTs);
  if (anchorTs === undefined) {
    for (const m of items) {
      const parsed = parseTimestampMs(m?.ts);
      if (parsed !== undefined) {
        anchorTs = parsed;
        break;
      }
    }
  }
  if (anchorTs === undefined) anchorTs = Date.now();

  let seq = 0;
  const skipped = new Set();
  for (const m of items) {
    if (!m || typeof m !== "object") continue;
    if (isSetupMessage(m)) {
      for (const list of [m.content, m.tool_calls, m.toolCalls]) {
        if (Array.isArray(list)) for (const call of list) if (call?.id) skipped.add(call.id);
      }
      continue;
    }
    if (skipped.has(m.toolCallId ?? m.tool_call_id)) continue;
    const role = String(m.role ?? "").toLowerCase();
    const parsedTs = parseTimestampMs(m.ts);
    const rawTs = parsedTs !== undefined ? parsedTs : anchorTs + seq;
    const timestamp = out.length && rawTs <= out[out.length - 1].timestamp ? out[out.length - 1].timestamp + 1 : rawTs;

    if (role === "user") {
      const text = stripInjectedEverosContext(extractText(m.content));
      if (!text || parseCommand(text)) continue;
      const redacted = redactInviteCodes(text);
      out.push({
        message_id: stableMessageId("u", m.id ?? `${turnKey}:u:${seq}:${redacted.slice(0, 120)}`),
        role: "user",
        sender_id: userId,
        content: redacted,
        timestamp,
      });
      seq++;
      continue;
    }

    if (role === "assistant") {
      const text = extractText(m.content);
      const rawCalls = [];
      if (Array.isArray(m.toolCalls)) rawCalls.push(...m.toolCalls);
      if (Array.isArray(m.tool_calls)) rawCalls.push(...m.tool_calls);
      const syntheticTools = [];
      if (Array.isArray(m.content)) {
        for (const block of m.content) {
          if (!block || typeof block !== "object") continue;
          if (
            block.type === "toolCall" ||
            block.type === "tool_use" ||
            block.type === "tool-call" ||
            block.type === "tool_call" ||
            block.type === "function_call"
          ) {
            rawCalls.push({
              id: block.id ?? block.call_id ?? block.callID,
              name: block.name,
              arguments: block.arguments ?? block.input ?? {},
            });
          } else if (block.type === "tool" && block.tool) {
            // OpenCode ToolPart: `{ type: "tool", callID, tool, state: { input, output, error } }`
            const callId = String(block.callID ?? block.id ?? `call_${seq}_${rawCalls.length}`);
            rawCalls.push({
              id: callId,
              name: block.tool,
              arguments: block.state?.input ?? block.input ?? {},
            });
            const toolOut = block.state?.output ?? block.state?.error;
            if (toolOut !== undefined && toolOut !== null) {
              syntheticTools.push({
                callId,
                content: typeof toolOut === "string" ? toolOut : JSON.stringify(toolOut),
                isError: block.state?.status === "error" || Boolean(block.state?.error),
              });
            }
          }
        }
      }
      const calls = rawCalls
        .filter((tc) => tc && (tc.name || tc.function?.name))
        .map((tc, idx) => {
          const fnName = String(tc.function?.name ?? tc.name);
          const rawArgs = tc.function?.arguments ?? tc.arguments;
          return {
            id: String(tc.id ?? `call_${seq}_${idx}`),
            type: "function",
            function: {
              name: fnName,
              arguments: redactInviteCodes(typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {})),
            },
          };
        });
      if (!text && !calls.length) continue;
      const redacted = redactInviteCodes(text);
      out.push({
        message_id: stableMessageId("a", m.id ?? `${turnKey}:a:${seq}:${redacted.slice(0, 120)}`),
        role: "assistant",
        sender_id: agentId,
        content: redacted,
        timestamp,
        ...(calls.length ? { tool_calls: calls } : {}),
      });
      seq++;
      for (const st of syntheticTools) {
        const stTs = out[out.length - 1].timestamp + 1;
        out.push({
          message_id: stableMessageId("t", `${turnKey}:t:${seq}:${st.callId}`),
          role: "tool",
          sender_id: agentId,
          content: redactInviteCodes(truncateMiddle(st.isError ? `[error] ${st.content}` : st.content)),
          tool_call_id: st.callId,
          timestamp: stTs,
        });
        seq++;
      }
      continue;
    }

    if (role === "tool" || role === "toolresult") {
      const text = redactInviteCodes(truncateMiddle(extractText(m.content)));
      if (!text) continue;
      const toolCallId = String(m.toolCallId ?? m.tool_call_id ?? `call_${seq}`);
      out.push({
        message_id: stableMessageId("tr", m.id ?? `${turnKey}:tr:${toolCallId}:${seq}`),
        role: "tool",
        sender_id: agentId,
        tool_call_id: toolCallId,
        content: text,
        timestamp,
      });
      seq++;
    }
  }
  return filterCleanup ? omitMemoryCleanupTurns(out) : out;
}
