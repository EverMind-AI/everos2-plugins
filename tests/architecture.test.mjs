import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import path from "node:path";
import { verifyRecordingRoutes } from "../build/capture-boundary.mjs";
import { moduleImports } from "../build/module-imports.mjs";
import { declaredPorts, provider, validateCore } from "../build/bindings.mjs";
import { fileURLToPath } from "node:url";
import { entries, hosts, lib } from "../build/plugin-registry.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = name => fs.readFileSync(root + name, "utf8");
const sources = dir => fs.readdirSync(root + dir, { recursive: true })
  .filter(file => /\.[cm]?js$/.test(file)).map(file => dir + "/" + file);

// Look at the canonical tree. Installed copies deliberately have flat paths.
function forbidden(dir, pattern) {
  const violations = sources(dir).filter(file => pattern.test(read(file)));
  assert.deepEqual(violations, [], "Unexpected dependencies in " + violations.join(", "));
}

test("core can compare identities but cannot choose policy by assistant ID", () => {
  const check = source => moduleImports("core/example.js", source);
  check('/* "codex" */ const same = receipt.host === settings.host;');
  for (const id of Object.keys(hosts)) {
    const value = JSON.stringify(id);
    assert.throws(() => check('if ([' + value + '].includes(AGENT_NAME)) start();'), /Host-specific decision/);
    assert.throws(() => check('const agent = AGENT_NAME; if (agent === ' + value + ') start();'), /Host-specific decision/);
  }
  for (const source of [
    'const byHost = { codex: start }; byHost[identity.host]();',
    'switch (settings.host) { case other: break; }',
    'if (new Set(["co" + "dex"]).has(agent)) start();',
  ]) assert.throws(() => check(source), /Host-specific decision/);
});

test("domain decisions never select a route or interpret transport status", () => {
  forbidden("core", /["'](?:PATCH|GET|POST|DELETE|PUT)["']|\.workspace\(|\.status\s*[!=]==?\s*[345]\d\d\b|case [345]\d\d:|\bfetch(?:Impl)?\s*\(/);
});

test("host markup and event payloads are parsed before policy", () => {
  forbidden("core", /ide_opened_file|amux_terminal_context|pasted_content id=|const SKILL_LINK|input\.subagent_id/);
});

test("wire adapters never install credentials or run application workflows", () => {
  forbidden("adapters/services", /writeClientConfig|store\.write\(|\.withJoinLock\(|keepApplication\(|rememberCompletion\(|function redeemInvite\(|node:(?:child_process|readline|http)["']/);
});

test("both host tool surfaces delegate the entire invitation to the same use case", () => {
  for (const name of ["mcp/mcp", "generic/native-tools"]) {
    const source = read("adapters/hosts/" + name + ".js");
    assert.match(source, /\bhandleInvitation\(/);
    assert.doesNotMatch(source, /\bredeemInvite\(|\bjoinOutcome\(/);
  }
});

test("one owner for the join policy, unchanged compatibility entry per host", () => {
  for (const host of Object.keys(hosts)) {
    const targets = entries(host);
    assert.equal(targets.get(lib + "join.js"), "compat/join.js");
    assert.equal(targets.get(lib + "redeem-invite.js"), "core/onboarding/redeem-invite.js");
    assert.equal(new Set(targets.values()).size, targets.size);
  }
});

test("the transfer workflow is independent of transcript storage formats", () => {
  assert.doesNotMatch(read("core/history/import/transfer.mjs"), /item\.host\s*===|case ["'](?:claude-code|codex|pi|hermes)["']/);
});

test("all source ports are bound to real, loadable named operations", async () => {
  const { imports } = JSON.parse(read("package.json"));
  const registered = [...declaredPorts()].map(([name]) => name);
  assert.deepEqual(Object.keys(imports).filter(id => id.startsWith("#everos/")).sort(), registered.sort());
  for (const [name, { operations }] of declaredPorts()) {
    const implementation = await import(name);
    for (const operation of operations) {
      assert.notEqual(implementation[operation], undefined, name + "." + operation);
    }
  }
});

test("static imports cannot form cycles between adapters, services and use cases", () => {
  const graph = validateCore();
  const visited = new Set();
  function visit(file, ancestors) {
    assert.ok(!ancestors.includes(file), [...ancestors, file].join(" -> "));
    if (visited.has(file)) return;
    visited.add(file);
    // History readers also depend on the build registry outside the runtime tree.
    const imports = graph.get(file) ?? moduleImports(file, read(file));
    for (const { target: specifier, dynamic } of imports) {
      if (dynamic || !(specifier.startsWith(".") || specifier.startsWith("#everos/"))) continue;
      const dependency = specifier.startsWith("#") ? provider(specifier) : path.posix.join(path.posix.dirname(file), specifier);
      visit(dependency, [...ancestors, file]);
    }
  }
  for (const file of graph.keys()) visit(file, []);
});

test("MCP transport delegates hook checks and result presentation to the installed host", () => {
  assert.doesNotMatch(read("adapters/hosts/mcp/mcp.js"), /AGENT_NAME\s*[!=]==?|readHookStatus|hook-status\.js/);
  for (const host of Object.keys(hosts)) {
    const files = entries(host);
    if (!files.has("mcp.js")) continue;
    const adapter = files.get(lib + "mcp-client.js");
    assert.ok(adapter === "adapters/hosts/mcp/mcp-client.js" || adapter === "adapters/hosts/" + host + "/mcp-client.js");
    assert.equal(read(host + "/" + lib + "mcp-client.js").includes("hook-status.js"), files.has("hook-status.js"));
  }
});

test("only the application combines a one-use device grant with an invitation", () => {
  const page = read("adapters/hosts/interaction/join-review.js");
  assert.doesNotMatch(page, /redeemInvite\(|choice\.device_code|post\("(?:start|finish|claim)"/);
  assert.match(page, /submitReview\(/);
  assert.match(read("core/onboarding/submit-review.js"), /grantTarget\(choice\.device_code\) !== target/);
});

test("hook hosts share the capture decision and generic hosts use the same personal access policy", () => {
  const hook = entries("codex");
  const sibling = entries("claude-code");
  for (const file of ["hooks/scripts/flush.js", "hooks/scripts/tool-guard.js", lib + "hook-io.js",
    lib + "stop.js", lib + "capture-turn.js"]) {
    assert.ok(hook.has(file));
    assert.equal(hook.get(file), sibling.get(file), file);
  }
  assert.equal(hook.get(lib + "capture-turn.js"), "core/memory/capture-turn.js");
  for (const host of Object.keys(hosts)) {
    const installed = entries(host);
    assert.equal(installed.get(lib + "tool-access.js"), "core/tools/tool-access.js");
    const guard = installed.get(lib + "tool-guard-core.js") ?? installed.get("hooks/scripts/tool-guard.js");
    assert.match(read(guard), /authorizeTool\(/, guard + " must always pass through shared access checks");
  }
});

test("every registered JS capture entry reaches the shared writer", () => {
  const graph = validateCore();
  for (const host of Object.keys(hosts)) {
    const files = entries(host);
    const automation = JSON.parse(read(files.get("hooks/automation.json")));
    const entry = automation.entry ?? "hooks/scripts/" + (automation.commands?.Stop ?? "capture.js");
    const visited = new Set();
    function follow(file) {
      if (visited.has(file)) return;
      visited.add(file);
      for (const { target } of graph.get(file) ?? []) {
        if (!target.startsWith(".")) continue;
        const next = path.posix.join(path.posix.dirname(file), target);
        if (next.startsWith("adapters/hosts/") || next === "core/memory/capture-turn.js" ||
            next === "core/memory/recording.js" || next === "core/memory/generic-capture.js") follow(next);
      }
    }
    const start = files.get(entry);
    assert.ok(start, host + " has no capture entry at " + entry);
    follow(start);
    assert.ok(visited.has("core/memory/recording.js"), host + " bypasses permission before reading");
    assert.ok(visited.has("core/memory/generic-capture.js"), host + " bypasses shared delivery");
  }
});

test("host adapters cannot take over live delivery or after-write policy", () => {
  const file = "adapters/hosts/example/hook.js";
  const check = source => moduleImports(file, source);
  check('const ids = new Set(); ids.add("a");');
  const writer = 'import { writeCapturedTurn as save } from "../../../core/memory/generic-capture.js";';
  for (const code of [
    writer + 'save(client, { guard, config, messages });',
    'import { writeTurn as save } from "../../../core/memory/session.js";',
    'import * as storage from "../../../core/memory/session.js";',
    'const { addMessages } = await import("../../../core/memory/session.js");',
    'import { reportActivity } from "../../../core/project/activity.js";',
    'import { maybeConsolidate } from "../../../core/memory/consolidate.js";',
    'client.add({ session_id: id, messages: rows });',
    'engine["add"](batch);',
    'client.reportActivity(project, work);',
    writer,
    writer + 'save(client, { guard, messages });',
    writer + 'save(client, { config, messages });',
    writer + 'save(client, { guard, config: null, messages });',
  ]) assert.throws(() => check(code), /shared capture/);
});

test("no duplicate copies of host modules are maintained as canonical source", () => {
  const seen = new Map();
  for (const name of sources("adapters/hosts")) {
    const text = read(name);
    if (text.length < 500) continue;
    assert.ok(!seen.has(text), name + " duplicates " + seen.get(text));
    seen.set(text, name);
  }
});

test("deployment-specific input formats cannot drift into policy or host code", () => {
  for (const dir of ["core", "adapters/hosts"]) {
    forbidden(dir, /evr-|\bevk(?:_|\[)|\\?\/join\\?\/|#invite=/);
  }
});

test("the application consumes service results rather than deployment flags or raw error codes", () => {
  forbidden("core/onboarding", /\bcloud\b/);
  forbidden("core", /\.(?:paired|browserLogin|acceptsForm)\b|\bpaired\b|["'](?:confirming|invitation_target_mismatch|target_mismatch|code_invalid|invite_revoked|authorization_expired|invite_denied)["']|\.space_name\b/);
  forbidden("core/onboarding", /\breply\.(?:code|reasonCode|error)\b|\.invite\(["'](?:preview|status)["']/);
});

test("only the tool policy decides off, paused and personal tool use", () => {
  for (const file of ["adapters/hosts/hooks/tool-guard.js", "adapters/hosts/generic/tool-guard-core.js", "adapters/hosts/mcp/mcp.js"]) {
    assert.doesNotMatch(read(file), /\.(?:paused|personalConfirmed|requestedRead|upload|destination)\b|personalToolDenied\(|canReadWhilePaused\(/);
    assert.match(read(file), /authorizeTool\(/);
  }
});

test("the shared tool policy separates recording switches from scope isolation", async () => {
  const { toolDecision } = await import("../core/tools/tool-access.js");
  assert.equal(typeof toolDecision, "function", "all host paths need the same permission decision");
  for (const state of [{ upload: false }, { upload: false, paused: true }, { upload: true }]) {
    assert.equal(toolDecision({ tool: "wiki_read", state }).project, true);
    assert.equal(toolDecision({ tool: "memory_search", state }).project, true);
    assert.equal(toolDecision({ tool: "task_create", state }).project, true);
    assert.equal(toolDecision({ tool: "everos_join", args: { code: "connect" }, state }).manage, true);
  }
  for (const call of [
    { tool: "wiki_read", state: undefined },
    { tool: "wiki_read", state: { upload: true, destination: "personal" } },
    { tool: "wiki_read", state: { upload: false, destination: "personal" } },
    { tool: "wiki_read", state: { upload: true, targetPaused: true } },
    { tool: "task_create", primary: false, state: { upload: true } },
  ]) assert.ok(toolDecision(call).deny);
  assert.ok(toolDecision({ tool: "everos_status", state: undefined }).local);
});

test("an untrusted preview cannot supply an empty or malformed identity", async () => {
  const { serviceFor } = await import("../adapters/services/service.js");
  const protocol = serviceFor({}, "https://example.test", {});
  const preview = patch => protocol.describePreview({ data: { require_approval: true,
    project_id: "p", project_name: "EverAlgo", ...patch } }, {}, { subject: { id: "one" } }).kind;
  assert.equal(preview({}), "ready");
  assert.equal(preview({ subject_id: null }), "ready"); // older anonymous previews
  assert.equal(preview({ subject_id: "one" }), "ready");
  for (const field of ["requires_sign_in", "needs_name"]) {
    for (const value of [true, false]) assert.equal(preview({ [field]: value }), "ready");
    for (const value of ["false", 0, 1, null, [], {}]) assert.equal(preview({ [field]: value }), "unavailable");
  }
  for (const subject_id of ["", " ", false, 0, [], {}, "two"]) assert.equal(preview({ subject_id }), "unavailable");
  for (const project_id of ["", " ", false, 0, [], {}]) assert.equal(preview({ project_id }), "unavailable");
});

test("target changes block even unscoped search and own-session reads", async () => {
  const { toolDecision } = await import("../core/tools/tool-access.js");
  const state = { upload:true, targetPaused:true, personalConfirmed:true };
  for (const tool of ["read","memory_search","raw_read"]) {
    assert.match(toolDecision({ tool, args:{ ref:"session:s" }, state, own:"s" }).deny, /previous EverOS identity/);
  }
});

// These apply to installed helpers as well as the main invitation path.
test("only services handle deployment URLs, transport errors and browser bindings", () => {
  for (const dir of ["adapters/hosts", "core", "infra", "ports"]) {
    forbidden(dir, /\/#web-login\/|\.status\s*[!=]==?\s*[345]\d\d\b|\b(?:gateway|cloudSettings|loginEndpoints|EVEROS_CLOUD_(?:WEB_)?URL)\b/);
  }
});
test("all canonical host requests use declared service ports", () => {
  forbidden("adapters/hosts", /(?:from\s*|import\s*\(\s*)["'][^"']*\/services\//);
  forbidden("infra", /(?:from\s*|import\s*\(\s*)["'][^"']*\/adapters\//);
  forbidden("adapters/services", /(?:from\s*|import\s*\(\s*)["'][^"']*\/hosts\//);
});
test("native inputs remain host facts even in private and confirmation commands", () => {
  forbidden("core", /\binput\??\.(?:transcript_path|prompt_id|turn_id|agent_id|subagent_id)\b/);
});
test("replay destinations and retry decisions stay in the application", () => {
  forbidden("adapters/hosts/history", /\bretry_extraction_task_id\b|\bdestination:\s*"personal"|\bpersonalConfirmed:\s*true|\bclient\.openSession\(/);
});
test("both tool surfaces let the core resume a pending project before use", () => {
  for (const name of ["mcp/mcp", "generic/native-tools"]) {
    const source = read("adapters/hosts/" + name + ".js");
    assert.match(source, /\bprepareProjectUse\(/);
    assert.doesNotMatch(source, /\bresumeApplications\(|\bpersonalConfirmed\b|\.destination\s*===/);
  }
});

test("the installation and service own the physical paths, the core owns consent and rechecks", () => {
  forbidden("core", /import\.meta|\bnew URL\(|\bnode:(?:url|fs|child_process)\b/);
  forbidden("adapters/hosts/interaction", /\b(?:state\.verifier\s*=|requesting_keys|canWrite|readJson\(file\)|approvals\.set|projectInfo\(|cfg\.subject\s*!==\s*member\.id)/);
  forbidden("infra/history", /\b(?:inspectDirectory|project\.anchors|project\.access)\b/);
  assert.match(read("core/history/import/consent.mjs"), /approval\.fingerprint !== context\.fingerprint/);
  assert.match(read("core/history/import/consent.mjs"), /claimReview: \(\) => approvals\.delete\(session\)/);
  for (const entry of ["review", "project-scope"]) {
    assert.match(read("core/history/import/" + entry + ".mjs"), /\bwritable as canWrite\b/);
  }
});

test("recording gates include document publishing, transcript recovery and privacy changes", async t => {
  for (const host of [...Object.keys(hosts), "hooks", "generic"]) {
    forbidden("adapters/hosts/" + host, /\.(?:upload|destination|personalConfirmed|targetPaused)\b/);
  }
  assert.match(read("adapters/hosts/claude-code/artifact.js"), /\bsavePublishedDocument\(/);
  const { prepareCaptureGuard, authorizeDiskTurn } = await import("../core/memory/capture-policy.js");
  const { writeState } = await import("../infra/state.js");
  const { tmpdir } = await import("node:os");
  const dir = fs.mkdtempSync(path.join(tmpdir(), "everos-capture-"));
  t.after(() => fs.rmSync(dir, { force:true, recursive:true }));
  const config = { dataDir:dir };
  assert.ok(writeState(dir, "session", { upload:true, privacyGen:0 }));
  const guard = prepareCaptureGuard(dir, "session", config);
  const decide = () => authorizeDiskTurn(dir, "session", config, {
    guard, scan:{}, diskTurnId:"turn", authTurnId:"turn", actual:"same", expected:"same",
  });
  assert.equal(decide().ok, true);
  assert.ok(writeState(dir, "session", { upload:false, privacyGen:1 }));
  assert.equal(decide().ok, false);
  assert.ok(writeState(dir, "session", { upload:true, privacyGen:2 }));
  assert.equal(decide().ok, false);
});

test("legacy markers are bound to the original address and cannot be borrowed by another provider", async () => {
  const { claimBinding, restoreBinding, matchesClaim } = await import("#everos/target");
  const env = { EVEROS_CLOUD_URL:"https://one.example", EVEROS_CLOUD_WEB_URL:"https://web.example" };
  const config = {};
  const marker = { gateway:env.EVEROS_CLOUD_URL, web:env.EVEROS_CLOUD_WEB_URL };
  assert.deepEqual(claimBinding(config, marker.gateway, env), { server:marker.gateway, web:marker.web });
  const legacy = await import("../adapters/services/registry.js");
  assert.deepEqual(legacy.claimBinding(config, marker.gateway, env), marker);
  assert.equal(restoreBinding(config, marker, env).server, marker.gateway);
  assert.equal(matchesClaim(config, { server:marker.gateway, web:marker.web }, env), true);
  assert.equal(restoreBinding(config, { ...marker, provider:"another" }, env), null);
  assert.equal(restoreBinding(config, marker, { ...env, EVEROS_CLOUD_WEB_URL:"https://elsewhere.example" }), null);
  assert.equal(restoreBinding(config, marker, { ...env, EVEROS_CLOUD_URL:"https://elsewhere.example" }), null);
  const { browserAccess } = await import("#everos/website");
  const access = browserAccess({ url:"https://local.example" }, "codex", env);
  assert.equal(access.kind, "challenge");
  for (const input of [123456, null, "12345", "1234567", "123456\n"]) {
    assert.equal(await access.approve(input), "invalid");
  }
});

test("desktop, plugin and configuration writes share one identity replacement policy", async () => {
  const { default: policy } = await import("../core/connection/profile-policy.cjs");
  for (const name of Object.keys(hosts)) {
    assert.equal(entries(name).get(lib + "profile-policy.cjs"), "core/connection/profile-policy.cjs");
  }
  const previous = { subject:"one", space_id:"a", key:"old", url:"https://original.example/" };
  const input = { previous, subject:"one", spaceId:"a", url:"https://original.example", key:"new",
    assistant:"current", defaultName:"shared", recover:true };
  assert.equal(policy.writePlan(input).action, "update");
  assert.equal(policy.writePlan({ ...input, recover:false }).action, "assistant");
  for (const patch of [{ subject:"other" }, { spaceId:"b" }, { subject:null }, { url:"https://other.example" }]) {
    assert.equal(policy.writePlan({ ...input, ...patch }).action, "inactive");
  }
  assert.equal(policy.selectedProfile({ bound:"current", defaultName:"shared" }), "current");
  assert.equal(policy.selectedProfile({ bound:"current", explicit:"pinned" }), "pinned");
  assert.equal(policy.selectedProfile({ independent:true, bound:"current" }), null);
  forbidden("adapters", /from\s*["'][^"']*\/infra\//);
  forbidden("core", /\benv\.EVEROS_\w+/);
});

test("only service adapters interpret protocol errors; only host bindings read ambient MCP facts", () => {
  forbidden("core", /\b(?:error|err)\??\.(?:status\b|code\s*(?:[!=]==?|\?\?))/);
  assert.doesNotMatch(read("adapters/hosts/mcp/mcp-context.js"), /claudecode\/|x-codex-turn|process\.env/);
  forbidden("core", /\b(?:DESTINATION_CHANGED|REPLACED_SESSION|AUTOMATIC_MEMORY_OFF|CONNECTION_CHANGED)\b/);
  forbidden("adapters/hosts/mcp", /process\.env\.(?:CLAUDE|CODEX)_/);
  for (const host of Object.keys(hosts)) {
    const files = entries(host);
    if (!files.has("mcp.js")) continue;
    const code = read(host + "/" + lib + "mcp-client.js");
    if (host === "codex") assert.doesNotMatch(code, /claudecode\//);
    if (host === "claude-code") assert.doesNotMatch(code, /x-codex-turn/);
    if (host !== "codex") assert.doesNotMatch(code, /process\.env\.CODEX_/);
    if (host !== "claude-code") assert.doesNotMatch(code, /process\.env\.CLAUDE_/);
  }
});

test("recording contract rejects fake participation, direct writes and host-provided session decisions", () => {
  const check = code => moduleImports("adapters/hosts/example/hook.js", code);
  const entry = 'import { recordLive as record } from "../../../core/memory/recording.js";';
  const old = 'import { writeCapturedTurn as save } from "../../../core/memory/generic-capture.js";';
  for (const code of [
    old + "save(client,{config:undefined,guard,messages});",
    old + "save(client,{config,guard:{},messages});",
    old + "if(false) save(client,{config,guard,messages}); const db=client; db.add(batch);",
    'import { seal } from "../../../core/memory/session.js"; seal(client, options);',
    'import { endActivity } from "../../../core/project/activity.js"; endActivity(client, options);',
    'import { createClient as open } from "#everos/memory-client";',
    'import { beginLiveRead } from "../../../core/memory/recording.js";',
    entry + "record({config,hostSessionId:id},loadHistory());",
    entry + "record({config,hostSessionId:id},undefined);",
    entry + "record({config:undefined,hostSessionId:id},read);",
    entry + "record({config,hostSessionId:id,guard:{}},read);",
    entry + "record({config,hostSessionId:id,sessionOpened:true},read);",
    entry + "if(false) record({config,hostSessionId:id},read);",
    entry + "record({config,hostSessionId:id},read); const db=client; db.add(batch);",
    entry + "record({config,hostSessionId:id},read); const {add:send}=client; send(batch);",
  ]) assert.throws(() => check(code), /shared capture/, code);
  check(entry + "record({config,hostSessionId:id,cwd},read); const ids = new Set(); ids.add(id);");
});

test("the production build rejects a disconnected recording or closing entry for any registered host", () => {
  const graph = validateCore();
  for (const host of Object.keys(hosts)) {
    const files = entries(host);
    const automation = JSON.parse(read(files.get("hooks/automation.json")));
    const start = automation.entry ?? "hooks/scripts/" + (automation.commands?.Stop ?? "capture.js");
    const close = automation.entry ?? "hooks/scripts/flush.js";
    const check = dependencies => verifyRecordingRoutes(host, files, automation, dependencies);
    check(graph);
    // Leave all other installed modules intact. Merely shipping them is insufficient.
    assert.throws(() => check(new Map(graph).set(files.get(start), [])), /bypasses shared capture/, host);
    if (files.has(close)) {
      const file = files.get(close);
      const withoutEnd = graph.get(file).map(row => ({
        ...row, operations: row.operations.filter(name => name !== "finishRecording"),
      }));
      assert.throws(() => check(new Map(graph).set(file, withoutEnd)), /bypasses shared session closure/, host);
    }
  }
});

test("a recording route through a host helper must call the imported function", () => {
  const file = "adapters/hosts/codex/capture.js";
  const files = new Map([["hooks/scripts/capture.js", file]]);
  const graph = validateCore();
  const check = code => {
    const source = 'import { onStop as stop } from "../hooks/stop.js"; ' + code;
    graph.set(file, moduleImports(file, source));
    verifyRecordingRoutes("example", files, {}, graph);
  };
  for (const code of ["", "if (false) stop(reader);", "const noop = () => {}; noop();"]) {
    assert.throws(() => check(code), /bypasses shared capture/);
  }
  check("stop(reader);");
});

test("history readers expose only source facts, while old CLI callers keep the shared operations", async () => {
  const { adapters } = await import("../adapters/hosts/history/transcripts.mjs");
  const { adapters: legacy } = await import("../scripts/history/adapters.mjs");
  const { seal } = await import("../scripts/history/hermes-sync.mjs");
  assert.deepEqual(Object.keys(legacy).sort(), Object.keys(adapters).sort());
  for (const [host, source] of Object.entries(adapters)) {
    assert.equal(source.sourceHost, host);
    assert.equal(typeof source.transcript.scanToTaggedMessages, "function", host);
    for (const name of ["syncHistory", "seal", "lockPersonal"]) {
      assert.equal(source[name], undefined, host + " must only supply a reader");
      assert.equal(typeof legacy[host][name], "function", host + " CLI lost " + name);
    }
    assert.equal(legacy[host].seal, seal);
  }
  for (const code of [
    'import { importClient as writer } from "#everos/history-api";',
    'const { importClient } = await import("#everos/history-api");',
    'import { syncHistory as replay } from "../../../core/history/sync-history.js";',
    'import { lockPersonal } from "../../../core/memory/session.js";',
    'import { sealDetail } from "../../../core/memory/session.js";',
    'import { replayHistory } from "../../../core/history/import/replay.mjs";',
  ]) assert.throws(() => moduleImports("adapters/hosts/example/archive.js", code), /shared capture/);
});
