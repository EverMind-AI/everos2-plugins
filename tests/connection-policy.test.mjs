import assert from "node:assert/strict";
import test from "node:test";
import { connectionAction, connectionDecision, effectiveProjectMode, memoryPolicy, recordingBlock, sameIdentity } from "../codex/hooks/scripts/lib/connection-policy.js";
import { connectionSummary } from "../codex/hooks/scripts/lib/connection-summary.js";
import { PERSONAL_SEARCH_GUIDANCE, searchInput } from "../codex/hooks/scripts/lib/search.js";
import { applyConnectionScope, isValidDiskState, parseState } from "../codex/hooks/scripts/lib/state-data.js";

const projects = [
  { id: "A", access: "admin" }, { id: "B", access: "member" },
  { id: "R", access: "viewer" }, { id: "X", access: "member", archived_at: "2026-12-01" },
];

test("each connection retains its original project across resume and switching", () => {
  assert.ok(isValidDiskState({}));
  for (const initialProject of [null, "A"]) {
    const original = parseState({ connKey: "first", initialProject });
    const other = applyConnectionScope(original, "second").state;
    assert.equal(other.initialProject, undefined);
    const resumed = applyConnectionScope(parseState({ ...other, initialProject: "B" }), "first");
    assert.equal(resumed.state.initialProject, initialProject);
  }
  for (const initialProject of [42, {}, "", "  "]) {
    assert.equal(isValidDiskState({ initialProject }), false);
    assert.equal(isValidDiskState({ savedConnections: { first: { initialProject } } }), false);
  }
});

test("a rejected or pending location survives a restart on its original connection only", () => {
  const hash = "f".repeat(64);
  for (const personalCheck of ["blocked", "verified", [hash], [hash, "a".repeat(64)]]) {
    const first = { connKey: "first", initialProject: null, personalCheck };
    assert.equal(isValidDiskState(first), true);
    const second = applyConnectionScope(parseState(first), "second").state;
    assert.equal(second.personalCheck, undefined);
    const restored = applyConnectionScope(parseState(second), "first").state;
    assert.deepEqual(restored.personalCheck, personalCheck);
  }
  for (const personalCheck of [false, null, "allowed", [], [hash, hash, hash], ["raw path"]]) {
    const damaged = { initialProject: null, personalCheck };
    assert.equal(isValidDiskState(damaged), false);
    assert.equal(isValidDiskState({ savedConnections: { first: damaged } }), false);
  }
});

test("only a confirmed non-project destination may use the outside-projects switch", () => {
  const current = { outside_projects: true, project_modes: {} };
  assert.equal(recordingBlock(current, projects, "A"), null);
  assert.equal(recordingBlock(current, projects, "B"), null);
  assert.equal(recordingBlock(current, projects, null), null);
  assert.equal(recordingBlock(current, projects, undefined), "unresolved");
  assert.equal(recordingBlock({ ...current, outside_projects: false }, projects, null), "outside");
  for (const id of ["R", "X", "revoked"]) assert.equal(recordingBlock(current, projects, id), "read_only");
  assert.equal(recordingBlock(current, null, null), "identity");
  assert.equal(recordingBlock(null, projects, "B"), "scope");
});

test("per-project modes cap viewer access and keep readonly and off independent of outside_projects", () => {
  const scope = { outside_projects: true, project_modes: { A: "readonly", B: "off", R: "collab" } };
  assert.equal(effectiveProjectMode(scope, projects[0]), "readonly");
  assert.equal(effectiveProjectMode(scope, projects[1]), "off");
  assert.equal(effectiveProjectMode(scope, projects[2]), "readonly");
  assert.deepEqual(memoryPolicy(scope, projects, "A"), {
    canRecall: true, canCapture: false, mode: "readonly", reason: "read_only",
  });
  assert.deepEqual(memoryPolicy(scope, projects, "B"), {
    canRecall: false, canCapture: false, mode: "off", reason: "project_off",
  });
  assert.deepEqual(memoryPolicy(scope, projects, "R"), {
    canRecall: true, canCapture: false, mode: "readonly", reason: "read_only",
  });
  assert.deepEqual(memoryPolicy({ outside_projects: true, project_modes: { R: "off" } }, projects, "R"), {
    canRecall: false, canCapture: false, mode: "off", reason: "project_off",
  });
  // Legacy scope shapes without project_modes fail closed.
  assert.equal(recordingBlock({ outside_projects: true, project_ids: null }, projects, "A"), "scope");
});

test("reconnect verifies the selected service and identity before reuse or replacement", () => {
  const active = { saved: "A", target: "A", hasKey: true, browserPair: true, canChoose: true };
  assert.equal(connectionAction(active), "verify");
  assert.equal(connectionAction({ ...active, credential: "verified" }), "reuse");
  assert.equal(connectionAction({ ...active, credential: "rejected" }), "pair");
  for (const credential of ["pending_approval", "unverified", "management"]) {
    assert.equal(connectionAction({ ...active, credential }), "blocked");
  }
  assert.equal(connectionAction({ ...active, target: "B" }), "choose");
  assert.equal(connectionAction({ ...active, target: "B", canChoose: false }), "blocked");
  assert.equal(connectionAction({ invitation: true, requiresReview: true }), "review");
  assert.equal(connectionAction({ ...active, invitation: true, browserPair: false, requiresReview: true }), "review");
  assert.equal(connectionAction({ ...active, invitation: true }), "pair");
  const who = { subject: "u", spaceId: "space" };
  const me = { subject: { id: who.subject }, space_id: who.spaceId };
  assert.equal(sameIdentity(who, me), true);
  assert.equal(sameIdentity(who, { ...me, space_id: "other" }), false);
  assert.equal(sameIdentity(who, { ...me, management: true }), false);
  assert.equal(sameIdentity(who, { ...me, subject: { id: "other" } }), false);
});

test("the personal lookup hint leaves the API default and explicit search scope untouched", () => {
  assert.match(PERSONAL_SEARCH_GUIDANCE, /track='chat' and omit project_id/);
  assert.equal(searchInput({ query: "my plan" }, {}).input.track, "work");
  const personal = { query: "my plan", track: "chat" };
  assert.deepEqual(searchInput(personal, {}).input, { ...personal, tier: "medium" });
  const chosen = { query: "my plan", project_id: "A", track: "work" };
  assert.deepEqual(searchInput(chosen, {}).input, { ...chosen, tier: "medium" });
});

test("only a reviewed, unchanged target may proceed from preview to commit", () => {
  const facts = { target: "A", saved: "A", hasKey: true, invitation: true, requiresReview: true };
  assert.deepEqual(connectionDecision(facts), { action: "BLOCK", target: "A", scope: "none", reason: "preview_required", next: "review" });
  assert.deepEqual(connectionDecision({ ...facts, reviewed: true }), {
    action: "COMMIT", target: "A", scope: "membership", reason: "verified_invitation", next: "redeem",
  });
  assert.equal(connectionDecision({ ...facts, reviewed: true, current: false }).action, "BLOCK");
  assert.deepEqual(connectionDecision({ ...facts, target: "B", canChoose: true }), {
    action: "ASK_USER", target: "B", scope: "assistant", reason: "different_target", next: "choose", choices: ["choose", "cancel"],
  });
  assert.equal(connectionDecision({ saved: "A", target: "A", hasKey: true, credential: "verified" }).action, "REUSE");
});
