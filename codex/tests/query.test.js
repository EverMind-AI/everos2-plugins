import test from "node:test";
import assert from "node:assert/strict";
import { buildQuery } from "../hooks/scripts/lib/query.js";

test("buildQuery leaves out the terminal context AMUX appends, before it clips", () => {
  const amux = `\n\n<amux_terminal_context>\n{"hostId":"h","terminals":"${"t".repeat(1500)}"}\n</amux_terminal_context>`;
  assert.equal(buildQuery(`v1.3${amux}`), "v1.3");
});
