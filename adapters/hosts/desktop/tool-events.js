// Only copy the public call fields. WorkBuddy also stores internal messages,
// provider metadata and reasoning alongside each event.
import { hasMemoryCleanupCall, includesCredential, isSetupMessage } from "#everos/credentials";
import { TOOL_RESULT_MAX_CHARS } from "../../../ports/constants.js";
import { extractText, truncateMiddle } from "../generic/generic-turn.js";

const identifier = value => typeof value === "string" && /^[\w.:/-]{1,256}$/.test(value) && !includesCredential(value);
const privateField = /(?:password|passwd|secret|api[_-]?key|access[_-]?key|token|authorization|cookie|private[_-]?key)["']?(?:\s*[:=]|\s+\S)/i;
const secretCommand = /\b(?:printenv|env)\b|\$\{?\w*(?:TOKEN|SECRET|PASSWORD|API_KEY)\b|\b(?:security find-\w+-password|aws configure get)\b/i;
const privateValue = /\bbearer\s+\S|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|glpat-)[\w-]{12,}|:\/\/[^\s/]+:[^\s/]+@/i;
const privateFile = /(?:^|[\s/"'])(?:\.env(?:\.[\w.-]+)?|\.ssh|\.aws|\.netrc|\.npmrc|managing\.key|everos2\/client\.json)(?=$|[\s/"'])/i;
const privateBlock = /<(?:system-reminder|host_context|workspace_context|everos_\w+|persisted-output|thinking|reasoning)\b/i;
const sensitive = text => privateField.test(text) || privateValue.test(text) || privateFile.test(text) || privateBlock.test(text);

// A memory lookup can contain private conversations or evidence from another
// project. Record the operation without copying that data into this project.
const memoryTool = /^(?:mcp__[^\s]*everos[^\s]*__|everos_|conversation_search$)/i;
const instructionTool = /^(?:Skill|ToolSearch|widget_guidelines)$/i;

function parseArgs(value) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

export function toolCall(row) {
  let name = row.name;
  let args = parseArgs(row.arguments ?? {});
  if (name === "DeferExecuteTool") {
    name = args?.toolName;
    args = parseArgs(args?.params ?? {});
  }
  const call = { tool_calls: [{ name, arguments: args }] };
  if (isSetupMessage(call) || hasMemoryCleanupCall(call)) return { privateTurn: true };
  if (!identifier(row.callId) || !identifier(name) || !args) return null;
  const encoded = JSON.stringify(args);
  const omit = memoryTool.test(name) || encoded.length > TOOL_RESULT_MAX_CHARS || sensitive(encoded) || secretCommand.test(encoded);
  return {
    name, id: row.callId, arguments: omit ? '{"omitted":true}' : encoded,
    omitResult: omit || instructionTool.test(name),
  };
}

export function toolOutput(row, call) {
  const status = ["error", "failed", "incomplete", "cancelled", "canceled"].includes(row.status)
    ? "[" + row.status + "] " : "";
  if (call.omitResult) return status + "[output omitted]";
  const blocks = Array.isArray(row.output) ? row.output : [row.output];
  const text = extractText(blocks.filter(b => typeof b === "string" ||
    (["text", "output_text", "input_text"].includes(b?.type) && typeof b.text === "string")));
  if (!text || sensitive(text) || includesCredential(text)) return status + "[output omitted]";
  // Repair any UTF-16 pair split at the truncation boundary before JSON encoding.
  return truncateMiddle(status + text).toWellFormed();
}
