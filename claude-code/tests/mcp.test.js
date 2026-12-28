import { confirmReview } from "../../tests/confirm-review.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { startFakeEngine, KEY, MCP_TOOLS, deadUrl } from "./helpers/fake-engine.js";
import { root, sandbox } from "./helpers/run-hook.js";

/** Run the bridge with these stdin lines; resolve with the stdout lines once it exits. */
function bridge(lines, env, cwd = root, followUp = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "mcp.js")], { cwd, env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    const answers = [];
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const pending = new Set(lines.filter(m => m?.id != null).map(m => m.id));
    createInterface({ input: child.stdout }).on("line", line => {
      if (!line) return;
      const answer = JSON.parse(line);
      answers.push(answer);
      if (followUp && pending.delete(answer.id) && !pending.size) {
        child.stdin.end(JSON.stringify(followUp) + "\n");
      }
    });
    const killer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("bridge did not exit")); }, 10000);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, answers, stderr });
    });
    const input = lines.map(l => typeof l === "string" ? l : JSON.stringify(l)).join("\n");
    if (followUp) child.stdin.write(input + "\n");
    else child.stdin.end(input);
  });
}

test("each request goes to <url>/mcp with the key, its answer comes back; a notification gets none", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, answers } = await bridge([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "two", method: "ping" },
    ], box.env);
    assert.equal(code, 0);
    assert.deepEqual(answers.sort((a, b) => String(a.id).localeCompare(String(b.id))), [
      { jsonrpc: "2.0", id: 1, result: { echo: "initialize", capabilities: { tools: { listChanged: true } } } },
      { jsonrpc: "2.0", id: "two", result: { echo: "ping" } },
    ]);
    const calls = engine.only("POST", "/mcp");
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => c.authorization === `Bearer ${KEY}`));
  } finally { await engine.close(); }
});

test("session_open and session_append are not offered: the hooks save the conversation, and the agent would save it twice", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { code, answers } = await bridge([
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "session_open", arguments: { id: "s1" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "session_append", arguments: { session_id: "s1", messages: [] } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "memory_search", arguments: { query: "x" } } },
    ], box.env);
    assert.equal(code, 0);
    const byId = Object.fromEntries(answers.map((a) => [a.id, a]));
    assert.deepEqual(byId[1].result.tools.map((t) => t.name), [...MCP_TOOLS.filter((n) => !n.startsWith("session_")), "everos_join", "everos_status", "everos_recording_settings", "everos_session_project", "everos_project_init", "everos_connector", "everos_project_history"]);
    for (const id of [2, 3]) {
      // a tool result with isError, as the engine answers a failed op: the model reads it
      assert.equal(byId[id].result.isError, true, `call ${id}`);
      assert.match(byId[id].result.content[0].text, /already saves this conversation/, `call ${id}`);
    }
    const schema = byId[1].result.tools.find(t => t.name === "memory_search").inputSchema;
    assert.deepEqual(schema.properties.tier.enum, ["light", "medium", "heavy"]);
    assert.equal(schema.properties.tier.default, "medium");
    assert.equal(schema.properties.track.default, "work");
    assert.equal("method" in schema.properties, false);
    const search = engine.only("POST", "/mcp").find(c => c.body.params?.name === "memory_search");
    assert.deepEqual(search.body.params.arguments, { query: "x", tier: "medium", track: "work" });
    assert.deepEqual(byId[4].result, { echo: "tools/call" });
    // the refused calls never reach the engine
    assert.deepEqual(engine.only("POST", "/mcp").map((c) => c.body.params?.name ?? c.body.method).sort(), ["memory_search", "tools/list"]);
  } finally { await engine.close(); }
});

test("MCP asks for inline attribution on memory reads, never on corrections", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { answers } = await bridge([{ jsonrpc: "2.0", id: 1, method: "tools/list" }], box.env);
    const tools = answers.find(a => a.id === 1).result.tools;
    const description = name => tools.find(tool => tool.name === name).description ?? "";
    for (const name of ["memory_search", "read"]) {
      assert.match(description(name), /When Markdown is allowed, bold only the remembered fact/);
      assert.match(description(name), /Example: [^*\n]+\*\*[^*\n]+\*\*[^*\n]+/);
    }
    assert.doesNotMatch(description("memory_correct"), /remembered fact/);
  } finally { await engine.close(); }
});

test("feedback language in tools/list follows client locale unless configured explicitly", async () => {
  const engine = await startFakeEngine();
  try {
    for (const [lang, expected] of [["auto", "zh"], ["en", "en"]]) {
      const box = sandbox({ url: engine.url, key: KEY, plugin: { lang } });
      const { answers } = await bridge([
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "fixture", locale: "zh_CN" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ], { ...box.env, LANG: "en_US" });
      const list = answers.find(a => a.id === 2).result.tools;
      for (const name of ["memory_search", "read"]) {
        const description = list.find(t => t.name === name).description;
        assert.equal(description.includes("用户指定的回复语言"), expected === "zh", name);
        assert.equal(description.includes("requested reply language"), expected === "en", name);
      }
      assert.doesNotMatch(list.find(t => t.name === "memory_correct").description ?? "", /回复语言|requested reply language/);
    }
  } finally { await engine.close(); }
});

test("memory_search retains explicit choices and rejects unsupported arguments before forwarding", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const valid = { tier: "heavy", track: "chat", project_id: ["a", "b"], top_k: 0 };
    const calls = [valid, { unknown_field: true }, { tier: "fast" }, { track: "other" }];
    const { answers } = await bridge(calls.map((args, id) => ({
      jsonrpc: "2.0", id, method: "tools/call",
      params: { name: "memory_search", arguments: { query: "x", ...args } },
    })), box.env);
    assert.equal(answers.length, calls.length);
    for (const id of [1, 2, 3]) assert.equal(answers.find(a => a.id === id).error.code, -32602);
    const sent = engine.only("POST", "/mcp");
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].body.params.arguments, { query: "x", ...valid });
  } finally { await engine.close(); }
});

test("calling a remote tool with a refused key, a dead engine, or no configuration is a JSON-RPC error naming why", async () => {
  const engine = await startFakeEngine();
  try {
    const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "memory_search", arguments: { query: "x" } } };
    const cases = [
      [sandbox({ url: engine.url, key: "evk_wrong" }), call, /401: key refused/],
      [sandbox({ url: await deadUrl(), key: KEY }), call, /cannot reach/],
      [sandbox({ client: null }), call, /not connected/],
    ];
    for (const [box, req, pattern] of cases) {
      const { code, answers } = await bridge([
        req,
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ], box.env);
      assert.equal(code, 0);
      const rpcResponses = answers.filter((a) => "id" in a);
      assert.equal(rpcResponses.length, 1, "nothing for the notification");
      assert.equal(rpcResponses[0].id, 7);
      assert.equal(rpcResponses[0].error.code, -32000);
      assert.match(rpcResponses[0].error.message, pattern);
    }
  } finally { await engine.close(); }
});

test("when the saved engine is dead or rejects the key, initialize/ping/tools/list fall back locally and expose everos_join to recover", async () => {
  const liveEngine = await startFakeEngine({
    redeemFn: () => ({ status: 401, error: "key refused" }),
  });
  const b32 = (obj) => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const bytes = Buffer.from(JSON.stringify(obj), "utf8");
    let bits = 0, value = 0, out = "";
    for (const b of bytes) {
      value = (value << 8) | b;
      bits += 8;
      while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
    return `evr-inv-${out.toLowerCase()}`;
  };
  const invite = b32({ u: liveEngine.url, s: "0123456789abcdef0123456789abcdef" });
  try {
    const cases = [
      [sandbox({ url: await deadUrl(), key: KEY }), /cannot reach/, true],
      [sandbox({ url: liveEngine.url, key: "evk_wrong" }), /401: key refused/, false],
    ];
    for (const [box, reasonPattern, expectCrossEngineBlocked] of cases) {
      // Discovery must remain available without authorizing a new identity.
      const file = box.env.EVEROS_AUTH__CLIENT_CONFIG;
      const before = fs.readFileSync(file, "utf8");
      const join = { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "everos_join", arguments: { code: invite } } };
      const { code, answers, stderr } = await bridge([
        { jsonrpc: "2.0", id: 0, method: "server/discover", params: {} },
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", id: 3, method: "tools/list" },
      ], box.env, root, join);
      // tools/list documents the literal prefix "evr-inv-…" without a code.
      assert.ok(!/evr-inv-[a-z2-7]+|evk_|evr-key-|0123456789abcdef0123456789abcdef/i.test(JSON.stringify(answers) + stderr),
        "no private input in recovery output");
      assert.equal(code, 0);
      const initIdx = answers.findIndex((a) => a.id === 1);
      assert.equal(answers.slice(0, initIdx).some((a) => a.method === "notifications/tools/list_changed"), false);
      const byId = Object.fromEntries(answers.filter((a) => "id" in a).map((a) => [a.id, a]));
      assert.equal(byId[0].error.code, -32601);
      assert.equal(byId[1].result.serverInfo.name, "everos");
      assert.deepEqual(byId[2].result, {});
      assert.deepEqual(byId[3].result.tools.map((t) => t.name), ["everos_join", "everos_status"]);
      assert.match(byId[3].result.tools[0].description, reasonPattern);
      assert.equal(byId[4].result.isError, true);
      const text = byId[4].result.content[0].text;
      assert.doesNotMatch(text, /evr-inv-|evk_|proj-joined/);
      const calls = liveEngine.only("POST", "/api/v3/collab/invites/redeem");
      if (expectCrossEngineBlocked) {
        assert.match(text, /different service.*saved connection .* is unchanged.*local connection overrides/);
        assert.equal(calls.length, 0);
      } else {
        assert.match(text, /saved key was rejected.*Nothing was redeemed.*personal connection code/);
        assert.equal(calls.length, 0, "a rejected key must not redeem even once");
        assert.ok(liveEngine.only("GET", "/api/v3/me").some(r => r.authorization === "Bearer evk_wrong"));
      }
      assert.equal(answers.some((a) => a.method === "notifications/tools/list_changed"), false);
      assert.ok(fs.readFileSync(file, "utf8") === before, "neither error changes the stored profile");
    }
  } finally { await liveEngine.close(); }
});

test("watcher stays quiet while a dead config is unchanged and emits tools/list_changed once updated externally", async () => {
  const liveEngine = await startFakeEngine();
  const box = sandbox({ url: await deadUrl(), key: KEY });
  const child = spawn(process.execPath, [path.join(root, "mcp.js")], {
    cwd: root,
    env: { PATH: process.env.PATH, ...box.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const received = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (line.trim()) received.push(JSON.parse(line));
    }
  });
  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(received.length, 1, "should answer tools/list without spamming list_changed on unchanged dead config");
    assert.deepEqual(received[0].result.tools.map((t) => t.name), ["everos_join", "everos_status"]);

    fs.writeFileSync(
      box.env.EVEROS_AUTH__CLIENT_CONFIG,
      JSON.stringify({ url: liveEngine.url, key: KEY, assistants: { "claude-code": "default" } }),
      { mode: 0o600 },
    );
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(
      received.some((m) => m.method === "notifications/tools/list_changed"),
      "should notify tools/list_changed once client.json is replaced",
    );
  } finally {
    child.stdin.end();
    await new Promise((r) => child.once("close", r));
    await liveEngine.close();
  }
});

test("when not connected, mcp.js answers initialize locally, exposes everos_join, saves credentials only after browser confirmation", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ client: null });
  const b32 = (obj) => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const bytes = Buffer.from(JSON.stringify(obj), "utf8");
    let bits = 0, value = 0, out = "";
    for (const b of bytes) {
      value = (value << 8) | b;
      bits += 8;
      while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
    return `evr-inv-${out.toLowerCase()}`;
  };
  const invite = b32({ u: engine.url, s: "0123456789abcdef0123456789abcdef" });
  try {
    const { code, answers } = await bridge([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "everos_join", arguments: { code: `Join our team:\n\n${invite}\n` } } },
    ], box.env);
    assert.equal(code, 0);
    const init = answers.find((a) => a.id === 1);
    assert.equal(init.result.serverInfo.name, "everos");
    const list = answers.find((a) => a.id === 2);
    assert.deepEqual(list.result.tools.map((t) => t.name), ["everos_join", "everos_status"]);
    const joined = answers.find((a) => a.id === 3);
    assert.equal(joined.result.isError, false);
    await confirmReview(joined.result.content[0].text);
    assert.doesNotMatch(joined.result.content[0].text, new RegExp(KEY));
    assert.ok(!answers.some((a) => a.method === "notifications/tools/list_changed"));
    const cfgPath = box.env.EVEROS_AUTH__CLIENT_CONFIG;
    const saved = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(saved.url, engine.url);
    assert.equal(saved.key, KEY);
    assert.equal(saved.subject, "alice");
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
  } finally { await engine.close(); }
});

test("each request names the project directory's anchors, without the remote's credentials; the plugin's own directory names none", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "everos mcp-")));
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://ada:s3cret@GitLab.com/org/repo.git"]);
  try {
    const call = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    assert.equal((await bridge([call], box.env, repo)).code, 0);
    const [named] = engine.only("POST", "/mcp");
    assert.deepEqual(named.anchors.split(",").map(decodeURIComponent), ["git_remote=gitlab.com/org/repo", `path=${repo}`]);
    assert.doesNotMatch(named.anchors, /s3cret/);

    // CLAUDE_PROJECT_DIR wins over the working directory
    await bridge([call], { ...box.env, CLAUDE_PROJECT_DIR: repo }, os.tmpdir());
    assert.equal(engine.only("POST", "/mcp")[1].anchors, named.anchors);

    await bridge([call], box.env, root);
    assert.equal(engine.only("POST", "/mcp")[2].anchors, undefined);
  } finally {
    await engine.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("when the saved key is pending_approval (HTTP 403), tools/list explains the wait without guessing who approves", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({
      request_id: "r",
      error: { code: "pending_approval", message: "waiting for an admin to approve your join request", retryable: false },
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const box = sandbox({ url: `http://127.0.0.1:${port}`, key: KEY });
  try {
    const { code, answers } = await bridge([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ], box.env);
    assert.equal(code, 0);
    const list = answers.find((a) => a.id === 2);
    assert.deepEqual(list.result.tools.map((t) => t.name), ["everos_join", "everos_status"]);
    assert.match(list.result.tools[0].description, /waiting for administrator approval/);
    assert.doesNotMatch(list.result.tools[0].description, /team admin|project admin/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("when an older engine returns 403 pending_approval, mcp.js waits for the next explicit request instead of polling", async () => {
  let approved = false;
  let listHits = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const msg = JSON.parse(body || "{}");
      if (!approved) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({
          request_id: "r",
          error: { code: "pending_approval", message: "waiting for an admin to approve your join request", retryable: false },
        }));
        return;
      }
      if (msg.method === "tools/list") {
        listHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: MCP_TOOLS.map((name) => ({ name, inputSchema: { type: "object" } })) },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const box = sandbox({ url: `http://127.0.0.1:${port}`, key: KEY });
  const child = spawn(process.execPath, [path.join(root, "mcp.js")], {
    cwd: root,
    env: { PATH: process.env.PATH, ...box.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const received = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (line.trim()) received.push(JSON.parse(line));
    }
  });
  const waitFor = async (predicate, timeoutMs = 6000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting; received=${JSON.stringify(received)}`);
  };
  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    await waitFor(() => received.some((m) => m.id === 2));
    assert.deepEqual(received.find((m) => m.id === 2).result.tools.map((t) => t.name), ["everos_join", "everos_status"]);
    assert.equal(received.some((m) => m.method === "notifications/tools/list_changed"), false);

    // Admin approves on the server side; client.json stays untouched.
    approved = true;
    const before = listHits;
    await new Promise(r => setTimeout(r, 2500));
    assert.equal(listHits, before);
    assert.equal(received.some(m => m.method === "notifications/tools/list_changed"), false);

    // Host follows up with tools/list and gets the full tool list.
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
    await waitFor(() => received.some((m) => m.id === 3));
    assert.deepEqual(
      received.find((m) => m.id === 3).result.tools.map((t) => t.name),
      [...MCP_TOOLS.filter((n) => !n.startsWith("session_")), "everos_join", "everos_status", "everos_recording_settings", "everos_session_project", "everos_project_init", "everos_connector", "everos_project_history"],
    );
  } finally {
    child.stdin.end();
    await new Promise((r) => child.once("close", r));
    await new Promise((resolve) => server.close(resolve));
  }
});

test("recovery probe does not poll when key is rejected with HTTP 401", async () => {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "unauthenticated", message: "revoked key" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const box = sandbox({ url: `http://127.0.0.1:${port}`, key: KEY });
  const child = spawn(process.execPath, [path.join(root, "mcp.js")], {
    cwd: root,
    env: { PATH: process.env.PATH, ...box.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const received = [];
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (line.trim()) received.push(JSON.parse(line));
    }
  });
  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    await new Promise((r) => setTimeout(r, 2400));
    assert.equal(hits, 1, "should not schedule remote recovery probes after HTTP 401");
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].result.tools.map((t) => t.name), ["everos_join", "everos_status"]);
  } finally {
    child.stdin.end();
    await new Promise((r) => child.once("close", r));
    await new Promise((resolve) => server.close(resolve));
  }
});
