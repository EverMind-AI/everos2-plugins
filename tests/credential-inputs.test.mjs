import { test } from "node:test";
import assert from "node:assert/strict";
import { includesCredential, isSetupMessage, redactInviteCodes } from "../codex/hooks/scripts/lib/credentials.js";

test("truncated history fragments remain private without widening the live credential filter", async () => {
  const { sensitive } = await import("../core/history/import/prescreen.mjs");
  for (const text of ["only evr-", "EVK_", "EvK-", "evK_"]) {
    assert.equal(sensitive(text), true);
    assert.equal(includesCredential(text), false);
  }
  assert.equal(sensitive("read the project notes"), false);
});

test("ordinary identifiers reach recall and tools, join turns stay private", () => {
  for (const id of ["observeCompactionsInRecall", "canChangeProjectMemberRole",
    "consolidateCheckIntervalMs", "AuthenticationServiceError", "abcdefghijklmnopqrstuvwxyz"]) {
    assert.equal(includesCredential({ text: "Fix " + id + "()" }), false, id);
    assert.equal(isSetupMessage({ content: id + "()" }), false, id);
    if (/[A-Z]/.test(id)) {
      for (const prefix of ["code ", "sample code: ", "decode ", "join "]) {
        assert.equal(isSetupMessage({ content: prefix + id + "()" }), false, prefix + id);
      }
    }
  }
  for (const name of ["everos_join", "mcp__everos__everos_join", "mcp_everos_everos_join", "mcp:everos.everos_join"]) {
    assert(isSetupMessage({ tool_calls: [{ function: { name } }] }), name);
  }
  const code = "JBSWY3DPEHPK3PXPJBSWY3DPEA";
  for (const text of [code, code.toLowerCase(), "invite: " + "a".repeat(26),
    "邀请码 " + "a".repeat(26), "Code: " + "a".repeat(26), "/join/" + "Ab".repeat(13),
    "https://example.org/join/" + code.toLowerCase(), "A".repeat(26), "evk_" + "x".repeat(48),
    "evr-inv-" + "a".repeat(50), "#pair=codex." + "b".repeat(64)]) {
    assert(isSetupMessage({ content: text }), text);
  }
});

test("a quoted confirmation is excluded even when the command itself would not execute", () => {
  for (const sample of [
    "/everos   web 123456", "confirm EverOS sign-in 123456", "确认登录　EverOS 123456",
    "EverOS   confirm 1234abcd", "EverOS   profile add here 1234abcd1234abcd",
  ]) {
    const text = "Please explain “" + sample + "”";
    assert.equal(includesCredential(text), true);
    assert.equal(isSetupMessage({ content: text }), true);
    assert.equal(redactInviteCodes(text + " " + text).includes("1234"), false);
  }
  for (const text of ["EverOS web 12345", "EverOS web 1234567", "项目 123456", "confirm the sign-in"]) {
    assert.equal(isSetupMessage({ content: text }), false);
    assert.equal(redactInviteCodes(text), text);
  }
});
