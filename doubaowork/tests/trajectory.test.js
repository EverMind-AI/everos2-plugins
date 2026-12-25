import test from "node:test";
import assert from "node:assert/strict";
import { parseTrace } from "../hooks/scripts/lib/trajectory.mjs";

const pair = (name, args, content, id = "id1") => [
  { role: "assistant", tool_calls: [{ id, type: "function", function: { name, arguments: args } }] },
  { role: "tool", tool_call_id: id, content },
];
const parse = rows => parseTrace(Buffer.from(rows.map(r => JSON.stringify(r)).join("\n")), "key", Date.now());

test("only visible tool pairs survive normalization and filtering", () => {
  const rows = [
    { role: "reasoning", content: "private chain" },
    ...pair("Bash", { command: "git status" }, "clean"),
    ...pair("execute_defer_tool", { toolName: "mcp__everos__memory_search", params: { query: "private lookup" } }, "private result", "id2"),
    ...pair("Bash", { command: "cat .env" }, "private secret", "id3"),
    { role: "tool", content: "private orphan" },
  ];
  const { tools } = parse(rows);
  assert.equal(tools.length, 6);
  assert.equal(tools[0].toolCalls[0].id, tools[1].toolCallId);
  assert.equal(tools[1].content, "clean");
  assert.match(tools[0].toolCalls[0].arguments, /git status/);
  assert.doesNotMatch(JSON.stringify(tools), /private|cat .env/);
  assert.equal(parse(pair("mcp__everos__memory_audit", {}, "private")).tools, null);
  assert.throws(() => parse([...rows, ...pair("Bash", {}, "duplicate")]), /Invalid tool call/);
});
