import test from "node:test";
import assert from "node:assert/strict";
import { countTokens, stripNoise, shouldRecall, buildQuery } from "../hooks/scripts/lib/query.js";

test("countTokens counts CJK characters individually and latin words as words", () => {
  assert.equal(countTokens("hello there world"), 3);
  assert.equal(countTokens("\u4f60\u597d\u4e16\u754c"), 4);
  assert.equal(countTokens("\u4fee\u590d the bug"), 4);
  assert.equal(countTokens("   "), 0);
});

test("stripNoise removes host-injected wrappers", () => {
  const input = "real question\n<system-reminder>ignore me</system-reminder>\n<ide_selection>x = 1</ide_selection>";
  assert.equal(stripNoise(input), "real question");
});

test("stripNoise removes an echoed memory block", () => {
  const input = "<everos_memory>\nold stuff\n</everos_memory>\nwhat did I decide?";
  assert.equal(stripNoise(input), "what did I decide?");
});

test("stripNoise folds fenced code and very long runs", () => {
  assert.equal(stripNoise("look at\n```js\nconst a = 1;\n```\nplease"), "look at\n[code]\nplease");
  assert.equal(stripNoise(`token ${"z".repeat(500)} end`), "token […] end");
});

test("shouldRecall skips slash commands and short acknowledgements", () => {
  assert.equal(shouldRecall("/everos:status"), false);
  // Long enough to clear the token floor, so this case tests the slash rule itself
  // and not the floor. Without it, deleting the slash guard leaves the suite green.
  assert.equal(shouldRecall("/everos:search which linter does this project use"), false);
  assert.equal(shouldRecall("ok"), false);
  assert.equal(shouldRecall("\u7ee7\u7eed"), false);
  assert.equal(shouldRecall("yes please"), false);
  assert.equal(shouldRecall("how should I handle auth here"), true);
  assert.equal(shouldRecall("\u8fd9\u4e2a\u9879\u76ee\u7528\u4ec0\u4e48\u683c\u5f0f\u5316\u5de5\u5177"), true);
});

test("shouldRecall ignores noise when counting", () => {
  assert.equal(shouldRecall("ok\n<system-reminder>a very long reminder with many words</system-reminder>"), false);
});

test("a host style change alone never recalls, even with conversation history", () => {
  const style = "<amux_output_style>\nThe output style changed to default\n</amux_output_style>";
  assert.equal(shouldRecall(style, { hasBefore: true }), false);
  assert.equal(shouldRecall("continue" + style, { hasBefore: true }), false);
  assert.equal(buildQuery(style + "\nkeep the existing API"), "keep the existing API");
});

test("buildQuery preserves the head and never returns noise", () => {
  const long = "word ".repeat(400);
  const q = buildQuery(long);
  assert.equal(q.length <= 500, true);
  assert.equal(q.startsWith("word word"), true);
  assert.equal(buildQuery("<system-reminder>x</system-reminder>real"), "real");
});

test("buildQuery leaves out the terminal context AMUX appends, before it clips", () => {
  const amux = `\n\n<amux_terminal_context>\n{"hostId":"h","terminals":"${"t".repeat(1500)}"}\n</amux_terminal_context>`;
  assert.equal(buildQuery(`v1.3${amux}`), "v1.3");
});

test("continuous Chinese is searchable and long identifiers are still folded", () => {
  const q = "网关".repeat(205) + "等待多久？";
  assert.ok(shouldRecall(q));
  assert.equal(buildQuery(q), q);
  assert.equal(buildQuery("请看" + "A".repeat(410) + "报错"), "请看[…]报错");
});

test("a question after a long pasted introduction keeps both ends in 500 characters", () => {
  const q = buildQuery("支付网关 " + "状态正常。".repeat(112) + " 蓝桥回滚要等几秒？");
  assert.ok(q.startsWith("支付网关") && q.endsWith("蓝桥回滚要等几秒？"));
  assert.ok(q.length <= 500);
  assert.doesNotMatch(buildQuery("a".repeat(200) + " " + "😀".repeat(170) + " tail"), /[\uD800-\uDFFF]/u);
});

test("bare continuations skip even with history, specific follow-ups still recall", () => {
  for (const prompt of ["继续", "请继续吧！", "继续执行。", "Please continue...", "GO on", "keep going!"]) {
    assert.equal(shouldRecall(prompt, { hasBefore: true }), false, prompt);
  }
  for (const prompt of ["继续修复登录", "continue tests", "why?", "continue.js"]) {
    assert.equal(shouldRecall(prompt, { hasBefore: true }), true, prompt);
  }
});
