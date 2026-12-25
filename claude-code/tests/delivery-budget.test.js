import test from "node:test";
import assert from "node:assert/strict";
import { recall } from "../hooks/scripts/lib/recall.js";
import { BLOCK_MAX_TOKENS, MEMORY_CLOSE, MEMORY_OPEN, render } from "../hooks/scripts/lib/render.js";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { tempDir } from "./helpers/run-hook.js";
import { amItem } from "./helpers/agent-fixtures.js";

test("digit-heavy build-number constraints stay strictly <= 6000 conservative tokens with valid XML", () => {
  const items = [amItem("ctx-rel", "constraint_context", "context", "release-pipeline")];
  for (let i = 1; i <= 220; i += 1) {
    items.push(
      amItem(
        `c-${String(i).padStart(4, "0")}`,
        "constraint",
        "constraint",
        `Never deploy release build 20261209${String(i).padStart(4, "0")} or artifact sha256=9f8e7d6c5b4a3${String(i).padStart(5, "0")} to prod-us-east-${i % 9}`,
        { version: 1 },
      ),
    );
  }
  const out = render(items, null, { lang: "en" });
  assert.ok(out);
  assert.ok(out.tokens <= BLOCK_MAX_TOKENS, `estimated tokens ${out.tokens} > ${BLOCK_MAX_TOKENS}`);
  assert.ok(out.block.startsWith(MEMORY_OPEN));
  assert.ok(out.block.endsWith(MEMORY_CLOSE));
  assert.ok(out.block.includes('<constraints context="release-pipeline">'));
  assert.ok(out.block.includes("</constraints>"));
  assert.ok(out.counts.agent.cut > 0, "oversized list should trim cleanly");
});

test("concurrent recalls arbitrate inside state lock (no double injection) and memory revisions v1->v2 re-deliver", async () => {
  const dir = tempDir();
  const sid = "concurrent-rev-1";
  let version = 1;
  let content = "Use ruff for linting";
  const engine = await startFakeEngine({
    transport: "fetch",
    searchFn: async () => {
      await new Promise((r) => setTimeout(r, 35));
      return {
        items: [
          amItem("ctx-1", "constraint_context", "context", "Lint"),
          amItem("c-1", "constraint", "constraint", content, { version }),
        ],
        truncated: null,
        degraded: [],
      };
    },
  });
  const prevFetch = globalThis.fetch;
  globalThis.fetch = engine.fetchImpl;
  const config = {
    url: engine.url,
    key: KEY,
    subject: "alice",
    profile: "default",
    dataDir: dir,
    memory: "agent_memory",
    lang: "en",
    recallTimeoutMs: 5000,
  };

  try {
    // Two overlapping recalls race for the same c-1@v1: ONLY ONE may inject it!
    const [a, b] = await Promise.all([
      recall({ session_id: sid, prompt: "check linter rules right now", cwd: dir }, { config, debug: () => {} }),
      recall({ session_id: sid, prompt: "check linter rules right now", cwd: dir }, { config, debug: () => {} }),
    ]);
    const injected = [a, b].filter((r) => r?.additionalContext?.includes("Use ruff for linting"));
    assert.equal(injected.length, 1, "concurrent recalls must never both inject the same leaf");

    // Same version v1 stays suppressed on next turn.
    const repeat = await recall({ session_id: sid, prompt: "check linter rules again", cwd: dir }, { config, debug: () => {} });
    assert.equal(repeat, undefined);

    // Engine revises same id c-1 to version 2 -> MUST be delivered!
    version = 2;
    content = "Use ruff and lint-imports before committing";
    const revised = await recall({ session_id: sid, prompt: "check updated linter rules", cwd: dir }, { config, debug: () => {} });
    assert.ok(revised?.additionalContext?.includes("Use ruff and lint-imports"));

    // v2 is now in ledger and suppressed on subsequent turn.
    const repeatV2 = await recall({ session_id: sid, prompt: "check updated linter rules again", cwd: dir }, { config, debug: () => {} });
    assert.equal(repeatV2, undefined);
  } finally {
    globalThis.fetch = prevFetch;
    await engine.close();
  }
});

test("resolveLang uses AgentMemory items only so a #1 English generic hit cannot flip Chinese AgentMemory to English", async () => {
  const dir = tempDir();
  const engine = await startFakeEngine({
    transport: "fetch",
    searchFn: () => ({
      items: [
        { id: "gen-1", type: "episode", content: "English generic memory ranked first.", why: { route: "bm25", rank: 1 }, source: {} },
        amItem("ctx-zh", "constraint_context", "context", "\u53d1\u7248\u89c4\u8303"),
        amItem("c-zh", "constraint", "constraint", "\u7981\u6b62\u8df3\u8fc7\u5355\u5143\u6d4b\u8bd5", { version: 1 }),
      ],
      truncated: null,
      degraded: [],
    }),
  });
  const prevFetch = globalThis.fetch;
  globalThis.fetch = engine.fetchImpl;
  const config = {
    url: engine.url,
    key: KEY,
    subject: "alice",
    profile: "default",
    dataDir: dir,
    memory: "all",
    lang: "auto",
    recallTimeoutMs: 5000,
  };
  try {
    const out = await recall({ session_id: "lang-filter-1", prompt: "check release rules", cwd: dir }, { config, debug: () => {} });
    assert.ok(out?.additionalContext?.includes("12\u67089\u65e5"), "Chinese AgentMemory should render with Chinese date format");
    assert.ok(out?.additionalContext?.includes("\u8bb0\u5fc6\u4e0e\u7528\u6237\u672c\u8f6e\u8bf4\u6cd5\u4e0d\u4e00\u81f4\u65f6"));
  } finally {
    globalThis.fetch = prevFetch;
    await engine.close();
  }
});

test("short package-name constraints (nginx/zstd/grpc/glib/clang) fit within 6000 estimated tokens", () => {
  const items = [amItem("ctx-pkg", "constraint_context", "context", "packages")];
  for (let i = 1; i <= 250; i += 1) {
    items.push(
      amItem(
        `pkg-${String(i).padStart(4, "0")}`,
        "constraint",
        "constraint",
        `nginx zstd grpc glib clang tmux psql zlib brotli service-${i}`,
        { version: 1 },
      ),
    );
  }
  const out = render(items, null, { lang: "en" });
  assert.ok(out);
  assert.ok(out.tokens <= BLOCK_MAX_TOKENS, `tokens=${out.tokens}`);
  assert.ok(out.counts.agent.cut > 0);
});

test("rare technical/chemistry Chinese constraints stay strictly within 6000 estimated tokens", () => {
  const elements = "\u9502\u94b4\u954d\u9530\u9492\u949b\u94a8\u94bc\u94cc\u94bd\u9506\u94cd\u94c8\u9567\u9568\u9495 ";
  const items = [amItem("ctx-chem", "constraint_context", "context", "\u7269\u6599\u6e05\u5355")];
  for (let i = 1; i <= 150; i += 1) {
    items.push(
      amItem(
        `chem-${i}`,
        "constraint",
        "constraint",
        `\u7269\u6599\u6e05\u5355 ${i} ${elements.repeat(6)}`,
        { version: i },
      ),
    );
  }
  const out = render(items, null, { lang: "zh" });
  assert.ok(out);
  assert.ok(out.tokens <= BLOCK_MAX_TOKENS, `tokens=${out.tokens}`);
  assert.ok(out.counts.agent.cut > 0);
});
