import assert from "node:assert/strict";
import test from "node:test";
import { classifyHooks, codexSurface, hookGuidance } from "../hook-status.js";

const events = ["sessionStart", "userPromptSubmit", "preToolUse", "stop", "sessionEnd", "preCompact"];
const hooks = events.map(eventName => ({ pluginId: "everos@everos2", eventName, enabled: true, trustStatus: "trusted" }));
const check = (first, features) => classifyHooks({ hooks: [{ ...hooks[0], ...first }, ...hooks.slice(1)], errors: [] }, features);

test("Codex review paths use explicit hints only and keep desktop first when uncertain", () => {
  assert.equal(codexSurface({ name: "codex-mcp-client" }, "Codex Desktop"), "desktop");
  assert.equal(codexSurface({ title: "Codex CLI" }), "cli");
  assert.equal(codexSurface({ name: "codex" }), "unknown");
  assert.equal(codexSurface({ name: "codex-cli" }, "Codex Desktop"), "unknown");
  for (const zh of [false, true]) {
    const desktop = hookGuidance("untrusted", "desktop", zh);
    assert.match(desktop, /EverOS 2.0 Memory/);
    assert.doesNotMatch(desktop, /\/hooks/);
    const cli = hookGuidance("untrusted", "cli", zh);
    assert.match(cli, /\/hooks/);
    assert.doesNotMatch(cli, /Settings|设置/);
    assert.match(hookGuidance("untrusted", "unknown", zh), /EverOS 2.0 Memory.*\/hooks/);
    assert.equal(hookGuidance("not_verified", "unknown", zh), "");
    assert.equal(hookGuidance("trusted", "unknown", zh), "");
  }
});

test("Codex current hook status is distinct from membership, enablement and capture", () => {
  assert.equal(check({}), "trusted");
  assert.equal(check({ trustStatus: "managed" }), "trusted");
  for (const trustStatus of ["modified", "untrusted"]) assert.equal(check({ trustStatus }), "untrusted");
  assert.equal(check({ enabled: false }), "disabled");
  assert.equal(check({}, { hooks: false }), "disabled");
  assert.equal(check({}, { codex_hooks: false }), "disabled");
  assert.equal(check({ pluginId: "everos@everos" }), "not_verified");
  assert.equal(check({ eventName: "stop" }), "not_verified");
  assert.equal(check({ trustStatus: "unknown" }), "not_verified");
  assert.equal(classifyHooks({ hooks: [], errors: [] }), "not_verified");
  assert.equal(classifyHooks({ hooks, errors: [{}] }), "not_verified");
  assert.equal(classifyHooks(undefined), "not_verified");
  assert.doesNotMatch(hookGuidance("not_verified", "desktop", false), /need review|untrusted|disabled/);
});
