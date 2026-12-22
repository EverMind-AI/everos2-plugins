// QwenWork Flash Desktop writes empty tool_use placeholders to its hook log.
// Resolve a step only by its native part ID and the initiating prompt ID.
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join as profilePath, dirname } from "node:path";
import { hasMemoryCleanupCall, isSetupMessage } from "../claude-code/hooks/scripts/lib/credentials.js";
import { parseCommand, setupRequest } from "../claude-code/hooks/scripts/lib/command-input.js";
import { toolCall, toolOutput } from "../workbuddy/hooks/scripts/lib/tool-events.js";

export function flashFile(root = profilePath(homedir(), ".qwenworkcn")) {
  return profilePath(root, ".harness/flash-cli/qwenwork/qwenwork.db");
}

export function openFlash(file) {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const { DatabaseSync } = process.getBuiltinModule?.("node:sqlite") ?? {};
  if (!DatabaseSync) throw new Error("QwenWork history requires Node.js SQLite support.");
  return new DatabaseSync(file, { readOnly: true });
}

export function promptText(text) {
  if (typeof text !== "string") return "";
  const clean = text.replace(/<(host_context|system-reminder|workspace_context|context_checkpoint)\b[^>]*>[\s\S]*?<\/\1>/gi, "").trim();
  return /<\/?(?:host_context|system-reminder|workspace_context|context_checkpoint|recent_conversation)\b/i.test(clean) ? "" : clean;
}

function visibleText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(b => b?.type === "text" && !b.synthetic && !b.ignored && typeof b.text === "string").map(b => b.text).join("\n");
}

function loadTools(db, prompt, entry) {
  if (!db || typeof entry.message?.id !== "string" || typeof prompt.promptId !== "string" || !prompt.sessionId ||
      prompt.sessionId !== entry.sessionId) return [];
  const parts = db.prepare(`
    SELECT t.data FROM part f
    JOIN message m ON m.id=f.message_id AND m.session_id=f.session_id
    JOIN message u ON u.id=? AND u.session_id=m.session_id
    JOIN session s ON s.id=m.session_id
    JOIN part t ON t.message_id=m.id AND t.session_id=m.session_id
    WHERE f.id=? AND json_extract(f.data,'$.type')='step-finish'
      AND json_extract(m.data,'$.role')='assistant' AND json_extract(m.data,'$.parentID')=u.id
      AND json_extract(u.data,'$.role')='user' AND COALESCE(s.parent_id,'')='' AND s.revert IS NULL
      AND json_extract(t.data,'$.type')='tool'
    ORDER BY t.time_created,t.id
  `).all(prompt.promptId, entry.message.id);
  return parts.map(part => JSON.parse(part.data));
}

function captureFlashTool(part) {
  const { callID, state, tool } = part;
  if (!state || !["completed", "error"].includes(state.status)) return null;
  const input = state.input;
  const wrapped = tool === "qw-builtin_qwenwork_mcp_tool_call";
  const name = wrapped ? input?.toolName : tool;
  const call = toolCall({ callId: callID, name, arguments: wrapped ? input?.arguments : input });
  if (!call || call.privateTurn) return call;
  // Built-in memory and tool discovery can expose other conversations.
  if (/^qw-builtin_(?:memory_|qwenwork_mcp_tool_|mcp__qw__)/i.test(name) ||
      /\bhistory\.mjs\b/.test(call.arguments)) {
    call.arguments = '{"omitted":true}';
    call.omitResult = true;
  }
  const content = toolOutput({ output: state.status === "error" ? state.error : state.output, status: state.status }, call);
  return { call, content };
}

export function normalizeFlash(scan, db) {
  for (const segment of scan.events) {
    if (segment.kind !== "segment") continue;
    const user = segment.entries.find(e => e.type === "user" && e.promptId);
    const text = promptText(visibleText(user?.message));
    let hidden = !text || parseCommand(text) || setupRequest(text) ||
      segment.entries.some(e => e.message && (isSetupMessage(e.message) || hasMemoryCleanupCall(e.message)));
    const entries = [], indices = [], seen = new Set();
    for (const [i, entry] of segment.entries.entries()) {
      if (hidden || !entry.uuid) continue;
      const push = record => { entries.push(record); indices.push(segment.entryIndices[i]); };
      if (entry === user) {
        push({ ...entry, promptSource: "typed", message: { role: "user", content: text } });
      } else if (entry.type === "assistant" && entry.message?.stop_reason === "tool_use") {
        const calls = [], results = [];
        for (const part of loadTools(db, user, entry)) {
          const pair = captureFlashTool(part);
          if (pair?.privateTurn) { hidden = true; break; }
          if (!pair || seen.has(pair.call.id)) continue;
          const { call, content } = pair;
          seen.add(call.id);
          calls.push({ type: "tool_use", id: call.id, name: call.name, input: JSON.parse(call.arguments) });
          results.push({ type: "tool_result", tool_use_id: call.id, content });
        }
        if (calls.length) {
          push({ ...entry, message: { role: "assistant", content: calls } });
          push({ type: "user", timestamp: entry.timestamp, message: { role: "user", content: results } });
        }
      } else if (entry.type === "assistant") {
        push({ ...entry, message: { role: "assistant", content: visibleText(entry.message) } });
      }
    }
    segment.entries = hidden ? [] : entries;
    segment.entryIndices = hidden ? [] : indices;
  }
  return scan;
}

export function normalizeHook(scan, file) {
  let db;
  try {
    if (file && dirname(file) === profilePath(homedir(), ".qwenworkcn/logs/hooks") &&
        lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
        scan.events.some(e => e.entries?.some(row => row.message?.stop_reason === "tool_use"))) {
      try { db = openFlash(flashFile()); } catch { /* Older runtimes can still record text. */ }
    }
    return normalizeFlash(scan, db);
  } finally { db?.close(); }
}
