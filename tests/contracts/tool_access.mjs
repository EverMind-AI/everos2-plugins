// Use each shipped permission entry point with persisted native session facts.
// Also pass selected calls over stdio without running the pre-tool hook.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hosts, lib } from "../../build/plugin-registry.mjs";

const cases = JSON.parse(fs.readFileSync(0, "utf8"));
const results = {};
net.Socket.prototype.connect = () => assert.fail("Tool authorization must be local");
globalThis.fetch = () => assert.fail("Unexpected fetch during tool authorization");

// The installed JS API returns user-facing denials. Never derive a reason
// from the test input: a denial for the wrong reason is a different result.
function rejection(message) {
  for (const [reason, pattern] of [
    ["personal_only", /personal mode/],
    ["target_paused", /previous EverOS identity/],
    ["target_mismatch", /project or session differs/],
    ["no_project", /no team project|needs a project binding/],
    ["primary_required", /primary (?:user |project )?session|primary (?:project )?conversation/],
  ]) {
    if (pattern.test(message)) return { reason };
  }
  assert.fail("Unrecognized denial: " + message);
}

function bridge(host, cfg) {
  const observations = path.join(cfg.dataDir, "requests.json");
  const calls = cases.filter(row => row.bridge).map(({ id, tool, args, turn }) => {
    const session = "host-" + id;
    const meta = host === "codex"
      ? { "x-codex-turn-metadata": { thread_id: session, turn_id: turn } }
      : { "claudecode/sessionId": session, "claudecode/promptId": turn };
    return { jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args, _meta: meta } };
  });
  assert(calls.length, "Missing stdio contract inputs");
  const proc = spawnSync(process.execPath, [
    "--import", new URL("./observe_mcp.mjs", import.meta.url).href,
    fileURLToPath(new URL("../../" + host + "/mcp.js", import.meta.url)),
  ], {
    cwd: cfg.dataDir,
    env: {
      PATH: process.env.PATH, HOME: cfg.dataDir, PLUGIN_DATA: cfg.dataDir,
      TMPDIR: cfg.dataDir, EVEROS_URL: cfg.url, EVEROS_KEY: cfg.key,
      EVEROS_NO_BROWSER: "1", OBSERVATIONS: observations,
    },
    input: calls.map(call => JSON.stringify(call) + "\n").join(""),
    encoding: "utf8", timeout: 10000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  assert(proc.stdout.trim(), host + " returned no stdio replies");
  const replies = proc.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => r.id).sort(), calls.map(c => c.id).sort(), host);
  const attempts = JSON.parse(fs.readFileSync(observations, "utf8"));
  for (const request of attempts) {
    assert.equal(request.method, "POST");
    assert.equal(request.url, cfg.url + "/mcp");
    assert(request.authorized);
    assert(calls.some(c => c.id === request.body.id));
  }
  return Object.fromEntries(replies.map(reply => {
    const sent = attempts.filter(row => row.body.id === reply.id);
    if (!sent.length) {
      assert.equal(reply.result?.isError, true, host + " " + reply.id);
      return [reply.id, rejection(reply.result.content[0].text)];
    }
    assert.equal(sent.length, 1, host + " " + reply.id);
    const { name, arguments: args } = sent[0].body.params;
    assert.deepEqual(sent[0].body, {
      jsonrpc: "2.0", id: reply.id, method: "tools/call", params: { name, arguments: args },
    });
    return [reply.id, { reason: "allowed", tool: name, args, anchors: sent[0].anchors }];
  }));
}

for (const [host, capabilities] of Object.entries(hosts)) {
  const root = new URL("../../" + host + "/" + lib, import.meta.url);
  const { authorizeTool } = await import(new URL("tool-access.js", root));
  const { projectToolInput } = await import(new URL("project-tools.js", root));
  const store = await import(new URL("state.js", root));
  const generic = capabilities.generic && await import(new URL("tool-guard-core.js", root));
  const cfg = { dataDir: path.join(process.env.HOME, host), url: "http://127.0.0.1:8901", key: "original" };
  const outcomes = {};
  for (const { id, tool, args, state, parent_state: parentState, turn, primary = true } of cases) {
    const session = "host-" + id;
    const parentSession = parentState ? "parent-" + id : null;
    const toFacts = (raw) => ({
      upload: raw.upload ?? true, destination: raw.destination ?? "auto",
      wrote: Boolean(raw.wrote),
      connKey: store.connectionKey(cfg),
      engineSessionId: "engine", targetPaused: raw.target_paused,
      personalConfirmed: raw.personal_confirmed, autoPaused: !!raw.recording_pause,
      initialProject: raw.initial_project,
      boundProject: raw.project_id && { id: raw.project_id },
    });
    assert(store.writeState(cfg.dataDir, session, toFacts(state)), host + " " + id);
    if (parentSession) {
      assert(store.writeState(cfg.dataDir, parentSession, toFacts(parentState)), host + " parent " + id);
    }
    const before = store.readStateDetail(cfg.dataDir, session);
    assert(before.ok && !before.missing, host + " " + id);
    const input = structuredClone(args);
    const access = authorizeTool(tool, input, session, cfg, turn, { primary, parentSession });
    if (generic) {
      const actual = generic.checkToolAllowed("mcp__everos__" + tool, input, session, cfg, { primary, parentSession });
      assert.equal(actual, access.deny ?? null, host + " " + id);
    }
    const scope = access.project ? projectToolInput(tool, input, session, cfg, { primary, parentSession }) : {};
    assert.deepEqual(store.readStateDetail(cfg.dataDir, session), before, host + " " + id);
    assert.deepEqual(input, args, host + " " + id);
    const denied = access.deny ?? scope.deny;
    assert(denied || access.manage || access.personal || access.project || access.local, host + " " + id);
    outcomes[id] = denied ? rejection(denied)
      : access.manage ? { reason:"allowed", args:{} } : access.local ? { reason: "local_status" }
      : { reason: "allowed", args: scope.updatedInput ?? args };
  }
  results[host] = { controls: !!capabilities.controls, outcomes };
  if (!capabilities.embedded) results[host].bridge = bridge(host, cfg);
}
process.stdout.write(JSON.stringify(results));
