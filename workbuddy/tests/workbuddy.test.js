// Exercise the shipped host entry points using an isolated WorkBuddy home.
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import { startFakeEngine, KEY } from "../../claude-code/tests/helpers/fake-engine.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { configure } from "../install.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const get = file => JSON.parse(fs.readFileSync(file));
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "workbuddy path '"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test("single install registers MCP and hooks, update and uninstall preserve user entries", t => {
  const home = fixture(t);
  const settings = path.join(home, "settings.json");
  const mcp = path.join(home, "mcp.json");
  const original = { hooks: { Stop: [{ hooks: [{ command: "user-script", type: "command" }] }] } };
  fs.writeFileSync(settings, JSON.stringify(original));
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { other: { command: "other" } } }));
  assert.ok(configure("install", root, home).ok);
  assert.ok(configure("update", root, home).ok);
  assert.equal(get(settings).hooks.Stop.length, 2);
  assert.ok(configure("check", root, home).ok);
  assert.ok(configure("uninstall", root, home).ok);
  assert.deepEqual(get(settings), original);
  assert.deepEqual(get(mcp), { mcpServers: { other: { command: "other" } } });
});

function install(home, action = "install") {
  const installer = path.resolve(root, "../scripts/install.mjs");
  const stdout = execFileSync(process.execPath, [installer, action, "--hosts", "workbuddy"], {
    env: { HOME: home, PATH: process.env.PATH, WORKBUDDY_CONFIG_DIR: home },
  });
  return JSON.parse(stdout).hosts.workbuddy;
}

test("fresh runtime offers MCP setup and reports its hook status", t => {
  const home = fixture(t);
  assert.equal(install(home).enabled, true);
  const connector = get(path.join(home, "mcp.json")).mcpServers.everos;
  const result = execFileSync(connector.command, connector.args, {
    env: { HOME: home, PATH: process.env.PATH },
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n",
    timeout: 10000,
  });
  const names = JSON.parse(result).result.tools.map(tool => tool.name);
  assert.ok(names.includes("everos_join"));
  assert.ok(names.includes("everos_status"));
  assert.equal(install(home, "check").enabled, true);
  assert.equal(install(home, "uninstall").installed, false);
});

test("installed hooks run after the downloaded plugin bundle is gone", t => {
  const home = fixture(t);
  const bundle = path.join(home, "bundle");
  const env = { HOME: home, WORKBUDDY_CONFIG_DIR: home, PATH: process.env.PATH };
  for (const host of ["claude-code", "cursor", "workbuddy"]) {
    fs.cpSync(path.resolve(root, "..", host), path.join(bundle, host), {
      recursive: true,
      filter: source => !["node_modules", "tests"].includes(path.basename(source)),
    });
  }
  configure("install", path.join(bundle, "workbuddy"), home);
  fs.renameSync(bundle, path.join(home, "moved"));
  const { hooks } = get(path.join(home, "settings.json"));
  for (const [event, groups] of Object.entries(hooks)) {
    const input = JSON.stringify({ hook_event_name: event, session_id: "isolated", cwd: home });
    // Fail-open hooks can exit zero on errors, so also check diagnostics.
    const run = spawnSync("/bin/sh", ["-c", groups[0].hooks[0].command], {
      cwd: home, env, input, encoding: "utf8", timeout: 10000,
    });
    assert.equal(run.status, 0, event);
    assert.equal(run.stderr, "", event);
  }
});

function row(id, role, text) {
  return JSON.stringify({ id, type: "message", role, timestamp: 1796980225563,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }] });
}

async function desktop(t, options) {
  const home = fixture(t);
  const engine = await startFakeEngine(options);
  t.after(() => engine.close());
  install(home);
  const hooks = get(path.join(home, "settings.json")).hooks;
  const transcript = path.join(home, "session.jsonl");
  const run = async (event, fields = {}) => {
    const command = hooks[event].at(-1).hooks[0].command;
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: path.dirname(home),
        EVEROS_URL: engine.url, EVEROS_KEY: KEY },
    });
    let err = "";
    child.stderr.on("data", chunk => { err += chunk; });
    child.stdout.resume();
    child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: "fixture", cwd: home,
      transcript_path: transcript, ...fields }));
    assert.equal(await new Promise(resolve => child.on("close", resolve)), 0);
    return err;
  };
  return { home, engine, run, transcript };
}

test("recall and Stop use workspace membership and skip host context and duplicate messages", async t => {
  const anchors = {};
  const { home, engine, run, transcript } = await desktop(t, { anchors });
  anchors["path=" + home] = "demo";
  const prompt = "<system-reminder>private host context</system-reminder><user_query>use image tag5</user_query>";
  fs.writeFileSync(transcript, [
    row("old", "user", "old turn"), row("a0", "assistant", "old reply"), row("prompt", "user", prompt),
    JSON.stringify({ type: "reasoning", content: "internal" }), row("reply", "assistant", "done"),
  ].join("\n") + "\n");
  assert.equal(await run("UserPromptSubmit", { prompt }), "");
  const searches = engine.only("POST", "/api/v3/memories/search");
  assert.ok(searches.some(r => r.body.query.includes("tag5")));
  assert.ok(searches.every(r => !r.body.query.includes("private")));
  assert.equal(await run("Stop"), "");
  assert.equal(await run("Stop"), "");
  const session = engine.sessions.get("fixture");
  assert.equal(session.agent, "workbuddy");
  assert.equal(session.project_id, "demo");
  assert.deepEqual(session.turns.map(m => m.content), ["use image tag5", "done"]);
  await run("UserPromptSubmit", { prompt: "everos off" });
  fs.appendFileSync(transcript, [row("u2", "user", "off prompt"), row("a2", "assistant", "off reply")].join("\n"));
  await run("Stop");
  assert.equal(session.turns.length, 2);
});

test("Stop respects recording limits outside a project", async t => {
  const { engine, run, transcript } = await desktop(t, { assistantScope: { outside_projects: false, project_modes: {} } });
  fs.writeFileSync(transcript, [row("u", "user", "sample"), row("a", "assistant", "reply")].join("\n"));
  await run("Stop");
  assert.ok(engine.only("GET", "/api/v3/me").some(r => (r.query.include ?? "").split(",").includes("assistant_scope")));
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
});

test("a setup, cleanup or malformed turn cannot replay earlier messages", async t => {
  const { engine, run, transcript } = await desktop(t);
  for (const prompt of ["evr-inv-abcdefghijklmnop", "<user_query>incomplete", "everos status", "cleanup"]) {
    const lines = [row("old", "user", "earlier"), row("a0", "assistant", "reply"), row("new", "user", prompt)];
    if (prompt === "cleanup") lines.push(JSON.stringify({ type: "function_call", name: "memory_purge" }));
    fs.writeFileSync(transcript, [...lines, row("a1", "assistant", "control reply")].join("\n"));
    assert.equal(await run("Stop"), "");
  }
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
});

for (const host of ["codex", "claude-code"]) {
  test("upgrade the " + host + " bridge and restore it on uninstall", async t => {
    const home = fixture(t);
    const config = path.join(home, "mcp.json");
    const before = { mcpServers: {
      everos: {
        command: host === "codex" ? process.execPath : "node",
        args: [path.join(home, ".config/everos2/plugins", host, "mcp.js")],
        ...(host === "codex" ? { type: "stdio" } : { env: { EVEROS_PROFILE: "demo" }, timeout: 45 }),
      },
      everos_team: { command: "team-bridge" },
    } };
    // An earlier installer left the manual bridge alongside current hooks.
    install(home);
    fs.writeFileSync(config, JSON.stringify(before));
    const check = spawnSync(process.execPath, [path.resolve(root, "../scripts/install.mjs"), "check", "--hosts", "workbuddy"], {
      env: { HOME: home, PATH: process.env.PATH, WORKBUDDY_CONFIG_DIR: home }, encoding: "utf8",
    });
    assert.equal(check.status, 1);
    assert.match(JSON.parse(check.stdout).hosts.workbuddy.error, /update --hosts workbuddy/);
    assert.deepEqual(get(config), before);
    const report = install(home, host === "codex" ? "update" : "install");
    assert.equal(report.migratedFrom, host);
    const after = get(config);
    const bridge = after.mcpServers.everos;
    assert.deepEqual(after.mcpServers.everos_team, before.mcpServers.everos_team);
    assert.equal(bridge.command, before.mcpServers.everos.command);
    assert.equal(bridge.env.EVEROS_PROFILE, before.mcpServers.everos.env?.EVEROS_PROFILE);
    assert.equal(bridge.timeout, before.mcpServers.everos.timeout);
    assert.equal(path.dirname(path.dirname(bridge.args[0])), path.join(home, "everos-managed-runtime"));
    const engine = await startFakeEngine();
    t.after(() => engine.close());
    const client = path.join(home, "client.json");
    fs.writeFileSync(client, JSON.stringify({ current: "demo", profiles: { demo: { url: engine.url, key: KEY } } }));
    const proc = spawn(bridge.command, bridge.args, {
      env: { HOME: home, PATH: process.env.PATH, EVEROS_AUTH__CLIENT_CONFIG: client, ...bridge.env },
      timeout: 10000,
    });
    let output = "";
    proc.stdout.on("data", chunk => { output += chunk; });
    proc.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n");
    assert.equal(await new Promise(resolve => proc.on("close", resolve)), 0);
    const names = JSON.parse(output).result.tools.map(tool => tool.name);
    for (const name of ["everos_status", "everos_join", "everos_project_init", "everos_connector"]) {
      assert.ok(names.includes(name), name);
    }
    for (const action of ["update", "check"]) {
      assert.ok(install(home, action).ok);
      assert.deepEqual(get(config), after);
    }
    install(home, "uninstall");
    assert.deepEqual(get(config), before);
  });
}

test("leave custom launchers and unrelated servers alone", t => {
  const home = fixture(t);
  const file = path.join(home, "mcp.json");
  const script = path.join(os.homedir(), ".config/everos2/plugins/codex/mcp.js");
  for (const everos of [
    { command: "custom", args: [script] },
    { command: "node", args: [script, "--custom"] },
    { command: "node", args: [script], type: "http" },
    { command: "node", args: [path.join(home, "other/mcp.js")] },
  ]) {
    const config = { mcpServers: { everos } };
    fs.writeFileSync(file, JSON.stringify(config));
    assert.throws(() => configure("update", root, home), /unmanaged/);
    assert.deepEqual(get(file), config);
    configure("uninstall", root, home);
    assert.deepEqual(get(file), config);
  }
});

test("disabled hooks and malformed settings fail before registering MCP", t => {
  const home = fixture(t);
  const file = path.join(home, "settings.json");
  for (const data of ['{"disableAllHooks":true}', '{broken']) {
    fs.writeFileSync(file, data);
    assert.throws(() => configure("install", root, home));
    assert.equal(fs.readFileSync(file, "utf8"), data);
    assert.equal(fs.existsSync(path.join(home, "mcp.json")), false);
  }
});

test("a placeholder root at startup does not pin an unbound destination", async t => {
  const anchors = {};
  const { home, engine, run, transcript } = await desktop(t, {
    anchors, assistantScope: { outside_projects: false, project_modes: { demo: "collab" } },
  });
  anchors["path=" + home] = "demo";
  await run("SessionStart", { cwd: "/", transcript_path: transcript });
  await run("UserPromptSubmit", { cwd: "/", prompt: "verify this workspace" });
  assert.equal(engine.sessions.size, 0);
  const prompt = { ...JSON.parse(row("p1", "user", "verify this workspace")), cwd: home, sessionId: "fixture" };
  const reply = row("r1", "assistant", "done");
  fs.writeFileSync(transcript, [JSON.stringify({ ...prompt, sessionId: "foreign" }), reply].join("\n"));
  await run("Stop", { cwd: "/" });
  assert.equal(engine.sessions.size, 0);
  fs.writeFileSync(transcript, [JSON.stringify(prompt), reply].join("\n"));
  await run("Stop", { cwd: "/" });
  const session = engine.sessions.get("fixture");
  assert.equal(session?.project_id, "demo");
  assert.deepEqual(session.turns.map(m => m.content), ["verify this workspace", "done"]);
});

test("installed WorkBuddy hints and setup filtering match desktop commands", async t => {
  const { home, engine, run, transcript } = await desktop(t);
  const bridge = get(path.join(home, "mcp.json")).mcpServers.everos.args[0];
  const lib = path.join(path.dirname(bridge), "hooks/scripts/lib");
  const { statusLine, parseCommand } = await import(pathToFileURL(path.join(lib, "commands.js")));
  assert.match(statusLine({ upload: true }, {}), /everos off stops uploading/);
  assert.match(statusLine({ upload: false }, {}), /everos on turns it back on/);
  assert.equal(parseCommand("everos off").name, "off");
  assert.equal(parseCommand("everos pause"), null);

  const prompt = "<user_query>Please connect me to EverOS</user_query>";
  fs.writeFileSync(transcript, [row("p", "user", prompt), row("a", "assistant", "setup response")].join("\n"));
  await run("UserPromptSubmit", { prompt });
  await run("Stop");
  assert.equal(engine.only("POST", "/api/v3/memories/search").length, 0);
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
});

function call(callId, name, args, extra = {}) {
  return JSON.stringify({ id: "call-" + callId, type: "function_call", callId, name,
    arguments: JSON.stringify(args), providerData: { internal: "hidden metadata" }, ...extra });
}

function result(callId, name, output, status = "completed", extra = {}) {
  return JSON.stringify({ id: "result-" + callId, type: "function_call_result", callId, name, status,
    output: typeof output === "string" ? { type: "text", text: output } : output, ...extra });
}

test("Stop records parallel calls and typed results once in disk order", async t => {
  const { engine, run, transcript } = await desktop(t);
  const bash = call("b", "Bash", { command: "npm test" });
  const reply = result("b", "Bash", "one failure", "incomplete");
  fs.writeFileSync(transcript, [
    row("prompt", "user", "run tests"), bash, bash,
    call("c", "DeferExecuteTool", { toolName: "mcp__ci__check", params: { job: 41 } }),
    result("c", "DeferExecuteTool", [{ type: "input_text", text: "ready" },
      { type: "reasoning", content: "hidden trace" }, { type: "image", data: "hidden bytes" }]),
    reply, reply, row("reply", "assistant", "one failing test"),
  ].join("\n"));
  await run("Stop");
  await run("Stop");
  const turns = engine.sessions.get("fixture").turns;
  assert.deepEqual(turns.map(m => m.role), ["user", "assistant", "assistant", "tool", "tool", "assistant"]);
  assert.equal(new Set(turns.map(m => m.message_id)).size, turns.length);
  const calls = turns.flatMap(m => m.tool_calls ?? []);
  assert.deepEqual(calls.map(c => [c.id, c.function.name, JSON.parse(c.function.arguments)]),
    [["b", "Bash", { command: "npm test" }], ["c", "mcp__ci__check", { job: 41 }]]);
  assert.deepEqual(turns.filter(m => m.role === "tool").map(m => [m.tool_call_id, m.content]),
    [["c", "ready"], ["b", "[incomplete] one failure"]]);
  assert.doesNotMatch(JSON.stringify(turns), /hidden/);
});

test("Stop omits secrets and private tool output and bounds long text", async t => {
  const { engine, run, transcript } = await desktop(t);
  fs.writeFileSync(transcript, [
    row("prompt", "user", "check the build"),
    call("a", "Bash", { command: "curl -H 'Authorization: Bearer hidden123' example.test" }),
    result("a", "Bash", "hidden response"),
    call("b", "Read", { file_path: "build.log" }),
    result("b", "Read", "Start " + "z".repeat(9973) + "🚀" + "z".repeat(20000) + " end"),
    call("c", "DeferExecuteTool", { toolName: "mcp__everos__memory_search", params: { query: "build" } }),
    result("c", "DeferExecuteTool", "hidden private memory"),
    call("d", "Bash", { command: "npm test" }),
    result("d", "Bash", "API_KEY=hidden_secret"),
    call("e", "Skill", { skill: "project-memory" }), result("e", "Skill", "hidden instructions"),
    call("f", "Read", { file_path: ".env" }), result("f", "Read", "hidden value"),
    call("g", "Read", { file_path: "summary.txt" }), result("g", "Read", "<system-reminder>hidden</system-reminder>"),
    call("h", "Bash", { command: "echo $API_KEY" }), result("h", "Bash", "hidden"),
    call("i", "Write", { text: "hidden".repeat(4000) }), result("i", "Write", "hidden"),
    call("j", "Read", { file_path: "test.log" }), result("j", "Read", "evk_hidden_example"),
    row("done", "assistant", "reported"),
  ].join("\n"));
  await run("Stop");
  const turns = engine.sessions.get("fixture").turns;
  assert.doesNotMatch(JSON.stringify(turns), /hidden/);
  const calls = turns.flatMap(m => m.tool_calls ?? []);
  assert.equal(calls.length, 10);
  assert.equal(calls[2].function.name, "mcp__everos__memory_search");
  assert.deepEqual(JSON.parse(calls[4].function.arguments), { skill: "project-memory" });
  const outputs = turns.filter(m => m.role === "tool");
  assert.equal(outputs.length, 10);
  assert.ok(outputs[1].content.isWellFormed());
  assert.match(outputs[1].content, /^Start .*chars omitted.* end$/s);
  assert.ok(outputs[1].content.length <= 20000);
});

test("ignore unmatched or foreign results and do not commit a partial tool turn", async t => {
  const { engine, run, transcript } = await desktop(t);
  fs.writeFileSync(transcript, [
    row("previous", "user", "yesterday"), call("old", "Read", {}), row("prior", "assistant", "done"),
    row("prompt", "user", "today"), result("old", "Read", "hidden earlier result"),
    call("x", "Read", {}, { arguments: "invalid" }), result("x", "Read", "hidden malformed"),
    call("b", "Bash", { command: "pwd" }, { sessionId: "fixture" }),
    result("b", "Read", "hidden mismatch"), result("b", "Bash", "hidden foreign", "completed", { sessionId: "other" }),
  ].join("\n") + "\n");
  await run("Stop");
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
  fs.appendFileSync(transcript, [result("b", "Bash", "path", "completed", { sessionId: "fixture" }),
    row("end", "assistant", "ok")].join("\n"));
  await run("Stop");
  const turns = engine.sessions.get("fixture").turns;
  assert.deepEqual(turns.map(m => m.content), ["today", "", "path", "ok"]);
});

test("wrapped setup and cleanup calls suppress the whole turn and off stops tool capture", async t => {
  const { engine, run, transcript } = await desktop(t);
  for (const toolName of ["mcp__everos__everos_join", "mcp__everos__memory_purge", "mcp__everos__memory_audit"]) {
    fs.writeFileSync(transcript, [
      row("user", "user", "review"), call("a", "Bash", { command: "pwd" }), result("a", "Bash", "private"),
      call("b", "DeferExecuteTool", { toolName, params: {} }), result("b", "DeferExecuteTool", "private"),
      row("end", "assistant", "ok"),
    ].join("\n"));
    await run("Stop");
  }
  await run("UserPromptSubmit", { prompt: "everos off" });
  fs.writeFileSync(transcript, [row("other", "user", "inspect"), call("x", "Bash", { command: "pwd" }),
    result("x", "Bash", "private"), row("answer", "assistant", "ok")].join("\n"));
  await run("Stop");
  assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
});
