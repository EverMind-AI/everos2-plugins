// Read only the main agent's local assignment and public tool events.
// The shell workspace is shared across chats. Never use it as the project cwd.
import { closeSync, constants, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash as traceDigest } from "node:crypto";
import { toolCall, toolOutput } from "../desktop/tool-events.js";
import { includesCredential } from "#everos/credentials";

export const profileRoot = join(homedir(), "Library/Application Support/DoubaoWork");
export const sessionFolder = "Default/.doubaowork/agent_mode/workspace/.sessions";
export const traceHash = value => traceDigest("sha256").update(value).digest("hex").slice(0, 32);

export function traceDirectory(root, relative) {
  const dir = join(root, relative);
  if (realpathSync(dir) !== join(realpathSync(root), relative)) {
    throw new Error("Unexpected Doubao Work directory link.");
  }
  return dir;
}

function loadTraceFile(file, limit) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error("Invalid Doubao Work file.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const data = readFileSync(fd);
    if (data.length !== stat.size) throw new Error("Doubao Work file changed while reading.");
    return { data, stat };
  } finally { closeSync(fd); }
}

export function mainFolder(root, id) {
  if (!/^\d{1,48}$/.test(id)) throw new Error("Invalid Doubao Work session ID.");
  const relative = join(sessionFolder, id, "agents");
  const agents = readdirSync(traceDirectory(root, relative)).filter(n => /^m_[a-zA-Z0-9_-]{1,96}$/.test(n));
  if (agents.length !== 1) throw new Error("Ambiguous main agent.");
  return { folder: traceDirectory(root, join(relative, agents[0], "system")), agent: agents[0] };
}

export function sessionFiles(root, id) {
  const { folder, agent } = mainFolder(root, id);
  const file = join(folder, "assignment.md");
  const { data, stat } = loadTraceFile(file, 1024 * 1024);
  const text = data.toString("utf8").replaceAll("\r\n", "\n");
  if (!text.startsWith("# Assignment\n- Agent ID: " + agent + "\n- Role: main\n- Assigned by: user\n")) {
    throw new Error("Unexpected assignment owner.");
  }
  const marks = [...text.matchAll(/^## \[([^\]\n]+)\] [^\n]+\n/gm)];
  const prompts = marks.map((m, i) => {
    const ts = Date.parse(m[1]);
    const content = text.slice(m.index + m[0].length, marks[i + 1]?.index).trim();
    if (!Number.isFinite(ts) || !m[1].endsWith("Z") || !content || content.length > 100000) {
      throw new Error("Invalid assignment entry.");
    }
    return { content, ts };
  });
  if (!prompts.length) throw new Error("Missing assignment.");
  const trace = loadTraceFile(join(folder, "trajectory.jsonl"), 16 * 1024 * 1024);
  return { file, prompts, data: trace.data, stat, traceStat: trace.stat };
}

// The trajectory has no native turn boundaries. Associate only an unchanged
// prefix and its new suffix with the prompt observed at submission.
export function checkpoint(session, prompt) {
  try {
    const { file, data, prompts } = sessionFiles(profileRoot, session.slice(4));
    const last = prompts.at(-1);
    if (last.content !== prompt.trim() || (data.length && data.at(-1) !== 10)) return;
    return { offset: data.length, prefix: traceHash(data), owner: traceHash(file), ts: last.ts };
  } catch (error) {
    // The desktop can create the main agent files after the submit event.
    if (error.code === "ENOENT") return { pending: true };
  }
}

export function visibleReply(text) {
  return typeof text === "string" && Boolean(text.trim()) &&
    !/<(?:thinking|reasoning|system-reminder|host_context)\b/i.test(text) && !includesCredential(text);
}

export function liveTools(session, saved, key) {
  if (!saved.trace) return [];
  try {
    const { file, data, prompts } = sessionFiles(profileRoot, session.slice(4));
    if (saved.trace.pending) {
      if (prompts.length !== 1 || prompts[0].content !== saved.text.trim() ||
          Math.abs(prompts[0].ts - saved.at) > 10000) return [];
      return parseTrace(data, key, saved.at).tools;
    }
    const { offset, prefix, owner, ts } = saved.trace;
    const last = prompts.at(-1);
    if (last.content !== saved.text.trim() || last.ts !== ts || owner !== traceHash(file) ||
        data.length < offset || traceHash(data.subarray(0, offset)) !== prefix) return [];
    return parseTrace(data.subarray(offset), key, saved.at).tools;
  } catch { return []; }
}

// Consume complete call/result pairs only. Never publish unpaired results,
// agent instructions, hidden reasoning or provider-specific metadata.
export function parseTrace(data, key, at) {
  const tools = [], pending = new Map(), seen = new Set();
  let answer;
  for (const line of data.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    // Only a terminal assistant row can be the stored final answer.
    answer = undefined;
    if (row.role === "assistant" && Array.isArray(row.tool_calls)) {
      for (const raw of row.tool_calls) {
        const fn = raw?.function;
        if (!fn || raw.type !== "function" || seen.has(raw.id)) throw new Error("Invalid tool call.");
        seen.add(raw.id);
        const name = fn.name === "execute_defer_tool" ? "DeferExecuteTool" : fn.name;
        const call = toolCall({ callId: raw.id, name, arguments: fn.arguments });
        if (call?.privateTurn) return { tools: null };
        if (call) pending.set(call.id, call);
      }
    } else if (row.role === "tool") {
      const call = pending.get(row.tool_call_id);
      if (!call) continue;
      pending.delete(call.id);
      const restricted = /^(tool_search|load_skill|history_search|enterprise_agentic_search)$/i.test(call.name) ||
        /history\.mjs|everos-team-search|team-search\.mjs|\.doubaowork\/agent_mode/i.test(call.arguments);
      const id = key + "-" + traceHash(call.id).slice(0, 16);
      tools.push({ role: "assistant", id: id + "-c", ts: at + tools.length + 1, content: "",
        toolCalls: [{ id: call.id, name: call.name, arguments: restricted ? '{"omitted":true}' : call.arguments }] });
      tools.push({ role: "tool", id: id + "-r", ts: at + tools.length + 1, toolCallId: call.id,
        content: restricted ? "[output omitted]" : toolOutput({ output: row.content }, call) });
    } else if (row.role === "assistant" && typeof row.content === "string") {
      if (includesCredential(row.content)) return { tools: null };
      if (visibleReply(row.content)) answer = row.content;
    }
  }
  return { tools, answer };
}
