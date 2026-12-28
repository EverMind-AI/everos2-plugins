#!/usr/bin/env node
/**
 * INVARIANT: Recording switches (`/off`, pause, `outside_projects`, `project_ids`)
 * govern automatic hook recall/capture ONLY — never block MCP tools here based on
 * session recording flags (`upload` or `paused`). MCP tools are restricted solely
 * by scope isolation (bound project / `/personal`) and real-time server ACL.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionEvent } from "#everos/host-input";
import { runHook } from "../../../ports/hook-io.js";
import * as transcript from "../../../ports/transcript.js";
import { authorizeTool, isSubagentAllowedTool } from "../../../core/tools/tool-access.js";
import { projectToolInput } from "../../../core/project/project-tools.js";
import { joinUpdatedInput } from "../common/join-input.js";
import { mcpClient } from "../mcp/mcp-client.js";
import { recordSubagentBridgeCall } from "#everos/session-store";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function unresolvedToolReason(errorReason) {
  return errorReason === "sqlite_unavailable"
    ? "EverOS: could not verify session identity because SQLite is unavailable on Node < 22 (install sqlite3/python3 or upgrade to Node 22+)."
    : "EverOS: could not verify session identity from the host database; memory tools are paused.";
}

function mergeParentSessions(stdinParent, inspected) {
  const list = [];
  const seen = new Set();
  const add = (val) => {
    if (typeof val !== "string" || !val.trim()) return;
    const trimmed = val.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      list.push(trimmed);
    }
  };
  if (Array.isArray(inspected)) inspected.forEach(add);
  else add(inspected);
  if (Array.isArray(stdinParent)) stdinParent.forEach(add);
  else add(stdinParent);
  return list.length ? list : null;
}

const EVEROS_MCP_PREFIX = /^(?:mcp__plugin_everos_everos__|mcp__everos__)/;

function unwrapToolCall(rawName, rawInput) {
  const name = String(rawName ?? "");
  const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
  if (name !== "DeferExecuteTool" && name !== "qw-builtin_qwenwork_mcp_tool_call") {
    return { tool: name.replace(EVEROS_MCP_PREFIX, ""), toolInput: input, wrapper: null };
  }
  const innerName = typeof input.toolName === "string"
    ? input.toolName
    : (typeof input.tool_name === "string" ? input.tool_name : "");
  if (!EVEROS_MCP_PREFIX.test(innerName)) {
    return { skip: true };
  }
  const argsKey = name === "DeferExecuteTool"
    ? ("params" in input ? "params" : ("arguments" in input ? "arguments" : "params"))
    : ("arguments" in input ? "arguments" : ("params" in input ? "params" : "arguments"));
  const rawInner = input[argsKey];
  const wasString = typeof rawInner === "string";
  let toolInput = {};
  let parseOk = true;
  if (wasString) {
    try {
      const parsed = JSON.parse(rawInner);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) toolInput = parsed;
      else parseOk = false;
    } catch {
      parseOk = false;
    }
  } else if (rawInner && typeof rawInner === "object" && !Array.isArray(rawInner)) {
    toolInput = rawInner;
  } else if (rawInner !== undefined && rawInner !== null) {
    parseOk = false;
  }
  return {
    tool: innerName.replace(EVEROS_MCP_PREFIX, ""),
    toolInput,
    wrapper: { rawInput: input, argsKey, wasString, parseOk },
  };
}

// PreToolUse on the plugin's own MCP tools (hooks.json names them): enforce
// session scope isolation (/personal, bound project, identity switch, subagent
// whitelist, and unreadable state) before the bridge (mcp.js) sends arguments
// to the engine. The bridge cannot always tell sessions apart; the host hands
// this hook the session id. Recording switches never block MCP tools here.
runHook("PreToolUse", async (input, { config }) => {
  const unwrapped = unwrapToolCall(input.tool_name, input.tool_input);
  if (unwrapped.skip) return undefined;
  const { tool, toolInput, wrapper } = unwrapped;
  if (wrapper && !wrapper.parseOk) {
    return { deny: "EverOS: malformed wrapped tool arguments; memory tool call refused." };
  }
  const ev = sessionEvent(input);
  let primary = ev.primary;
  let parentSession = ev.parentSessionId;
  let unresolvedParents = false;
  let unresolvedReason = null;
  if (typeof transcript.inspectSubagentTranscript === "function") {
    const info = await transcript.inspectSubagentTranscript(input.transcript_path, input, parentSession);
    if (info?.isSubagent) {
      primary = false;
      parentSession = mergeParentSessions(parentSession, info.parentSessions ?? info.parentSessionId);
      unresolvedParents = Boolean(info.unresolvedParents);
      unresolvedReason = info.errorReason ?? null;
    } else if (info?.unresolved) {
      return { deny: unresolvedToolReason(info.errorReason) };
    }
  } else {
    if (primary && await transcript.isSubagentTranscript?.(input.transcript_path, input)) {
      primary = false;
    }
    if (!parentSession && !primary) {
      parentSession = await transcript.subagentParentSession?.(input.transcript_path, input) ?? null;
    }
  }
  const access = authorizeTool(tool, toolInput, input.session_id, config, input.prompt_id ?? input.turn_id, {
    primary, parentSession,
  });
  if (access.deny) return { deny: access.deny };
  if (primary === false && unresolvedParents && isSubagentAllowedTool(tool)) {
    return {
      deny: unresolvedReason === "sqlite_unavailable"
        ? unresolvedToolReason("sqlite_unavailable")
        : "EverOS: could not verify parent session privacy; memory tools are paused.",
    };
  }
  const guard = await mcpClient.guardHandoff?.(input, config, tool, toolInput);
  if (guard) return guard;
  let updatedInput = null;
  if (access.project) {
    const scope = projectToolInput(tool, toolInput, input.session_id, config, {
      requireExplicitWrite: !!mcpClient.requiresExplicitWrite, primary, parentSession,
    });
    if (scope.deny) return scope;
    updatedInput = scope.updatedInput ?? null;
  } else if (access.manage) {
    updatedInput = joinUpdatedInput(tool, toolInput, input.cwd, PLUGIN_ROOT);
  }
  if (input.session_id && input.session_id !== "unknown") {
    recordSubagentBridgeCall(config.dataDir, {
      session: input.session_id,
      primary: primary !== false,
      tool,
      args: updatedInput ?? toolInput,
      parentSession: primary === false ? parentSession : null,
    });
  }
  if (!updatedInput) return undefined;
  const rewritten = wrapper
    ? { ...wrapper.rawInput, [wrapper.argsKey]: wrapper.wasString ? JSON.stringify(updatedInput) : updatedInput }
    : updatedInput;
  // Preserve the host's normal approval policy unless its adapter
  // requires an explicit decision for a validated input rewrite.
  return mcpClient.formatUpdatedInput?.(rewritten) ?? { updatedInput: rewritten };
});
