/** Rendering gets a calibrated cost without changing the search history. */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { buildAgentQuery } from "../codex/hooks/scripts/lib/agent-query.js";
import { clipToTokens, estimateTokens } from "../codex/hooks/scripts/lib/tokens.js";

const examples = JSON.parse(fs.readFileSync(new URL("fixtures/injection-tokens.json", import.meta.url), "utf8"));

test("delivery estimates agree with Hermes and do not decrease on longer prefixes", () => {
  for (const { text, tokens } of examples) {
    assert.equal(estimateTokens(text), tokens, text);
    let prefix = "";
    for (const char of text) {
      assert.ok(estimateTokens(prefix + char) >= estimateTokens(prefix), prefix);
      prefix += char;
    }
    for (const cap of [1, 4, 12, 32]) {
      const clipped = clipToTokens(text, cap);
      assert.ok(clipped.isWellFormed());
      assert.ok(estimateTokens(clipped) <= cap);
    }
  }
});

test("a compact display estimate does not let more history into a follow-up", () => {
  const history = "的".repeat(2600);
  assert.equal(estimateTokens(history), 2600);
  const { before } = JSON.parse(buildAgentQuery({ message: "Continue", before: [["user", history]] }));
  assert.equal(before[0][1], "的".repeat(1023) + "…" + "的".repeat(1023));
});
