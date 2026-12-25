import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hosts, lib } from "../build/plugin-registry.mjs";

function isolated(t, host) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-boundary-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: process.env.PATH,
    PLUGIN_DATA: home,
    EVEROS_NO_BROWSER: "1",
    EVEROS_KEY: "installed-test",
    EVEROS_URL: "http://127.0.0.1:8901",
    CODEX_THREAD_ID: "codex-parent",
    CLAUDE_CODE_SESSION_ID: "cc-child",
    CLAUDE_PROJECT_DIR: "/cc-only",
  };
  const root = new URL("../" + host + "/", import.meta.url);
  return { home, env, root, load: (file) => import(new URL(lib + file + ".js", root)) };
}

for (const [host, options] of Object.entries(hosts)) {
  if (!options.embedded)
    test(host + " isolates ambient MCP context and resolves one metadata source", (t) => {
      const { env, home, root } = isolated(t, host);
      const code = `import { mcpContext as ctx } from "${new URL(lib + "mcp-context.js", root)}";
      const meta = {"claudecode/sessionId":"cc","claudecode/promptId":"p",
        "x-codex-turn-metadata":{threadId:"cx",turnId:"t",workspaces:{"/cx-only":{}}}};
      console.log(JSON.stringify([ctx.callerSession({}),ctx.directory(),ctx.callerSession(meta),
        ctx.callerTurn(meta),ctx.workspace(meta,s=>s),
        ctx.callerSession({"claudecode/sessionId":"cc"}),
        ctx.callerSession({"x-codex-turn-metadata":{thread_id:"cx"}})]));`;
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
        env,
        cwd: home,
        encoding: "utf8",
      });
      assert.equal(child.status, 0, child.stderr);
      const expected = {
        codex: ["codex-parent", null, "cx", "t", "/cx-only", "codex-parent", "cx"],
        "claude-code": ["cc-child", "/cc-only", "cc", "p", null, "cc", "cc-child"],
      };
      assert.deepEqual(
        JSON.parse(child.stdout),
        expected[host] ?? [null, null, null, null, null, "cc", "cx"],
      );
    });

  test(host + " disabled and switched sessions remain local through tool dispatch", async (t) => {
    const { env, home, root, load } = isolated(t, host);
    const { loadConfig } = await load("config");
    const config = loadConfig(env);
    const store = await load("state");
    const { runCommand } = await load("commands");
    const { authorizeTool } = await load("tool-access");
    const sid = "local-check";
    for (const switched of [false, true]) {
      const facts = {
        upload: switched,
        targetPaused: switched,
        initialProject: "A",
        destination: "auto",
        connKey: store.connectionKey(config),
      };
      assert(store.writeState(config.dataDir, sid, facts));
      const before = store.readStateDetail(config.dataDir, sid);
      const expected = switched ? "target_paused" : "local";
      const check = (text) => {
        const data = JSON.parse(text.split("\n")[0]);
        assert.equal(data.connection, expected);
        assert.equal(data.capture, "paused");
        assert.equal(data.recall, "paused");
        for (const field of ["subject_id", "progress", "project_reads", "applications"])
          assert(!(field in data));
      };
      const picker = authorizeTool("everos_join", { code: "connections" }, sid, config);
      assert.equal(Boolean(picker.deny), false);
      assert.equal(Boolean(authorizeTool("everos_join", { code: "connect" }, sid, config).deny), switched);
      if (switched) {
        if (!options.embedded) {
          const file = path.join(home, "attempts");
          const meta =
            host === "codex"
              ? { "x-codex-turn-metadata": { thread_id: sid } }
              : { "claudecode/sessionId": sid };
          const proc = spawnSync(
            process.execPath,
            [
              "--import",
              new URL("./contracts/observe_mcp.mjs", import.meta.url).href,
              fileURLToPath(new URL("mcp.js", root)),
            ],
            {
              env: { ...env, OBSERVATIONS: file },
              cwd: home,
              encoding: "utf8",
              timeout: 8000,
              input:
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: { name: "everos_status", arguments: { project_id: "A" }, _meta: meta },
                }) + "\n",
            },
          );
          assert.equal(proc.status, 0, proc.stderr);
          assert.deepEqual(JSON.parse(fs.readFileSync(file)), []);
          check(JSON.parse(proc.stdout).result.content[0].text);
        }
        const attempts = [];
        const original = globalThis.fetch;
        globalThis.fetch = async () => {
          attempts.push("request");
          throw Error("unexpected I/O");
        };
        try {
          if (options.native) {
            const { executeNativeTool } = await load("native-tools");
            check((await executeNativeTool("everos_status", {}, { env, config, hostSessionId: sid })).text);
          }
          await runCommand({ name: "status" }, { session_id: sid }, { config, env });
        } finally {
          globalThis.fetch = original;
        }
        assert.deepEqual(attempts, []);
        assert.deepEqual(store.readStateDetail(config.dataDir, sid), before);
      } else {
        // Upload off keeps the local `/everos:status` hook command offline, while
        // explicit `everos_status` MCP/native calls remain decoupled from upload off
        // and bypass project_use pre-checks (including when a real `.applications`
        // pending record blocks normal project tools like `board`).
        assert.equal(authorizeTool("everos_status", { project_id: "A" }, sid, config).manage, true);
        const { digest, keepApplication } = await load("pending-join");
        const { records } = await load("application-store");
        const attempts = [];
        const original = globalThis.fetch;
        globalThis.fetch = async (url) => {
          attempts.push(String(url));
          throw Error("offline_probe");
        };
        try {
          const cmd = await runCommand({ name: "status" }, { session_id: sid }, { config, env });
          assert.match(cmd.stop, /upload is off/);
          assert.deepEqual(attempts, []);
          const pendingApp = (targetCfg, serverUrl) => keepApplication(targetCfg, {
            server: serverUrl,
            web: "https://login.example",
            context: digest("ctx-" + host),
            verifier: digest("proof-" + host),
            project: true,
            project_id: "A",
          });
          if (options.native) {
            pendingApp(config, config.url);
            assert.equal(records(config).length, 1);
            const { executeNativeTool } = await load("native-tools");
            // Control: a normal project tool IS blocked by the real pending application.
            const blockedBoard = await executeNativeTool("everos_board", { project_id: "A" }, { env, config, hostSessionId: sid });
            assert.equal(blockedBoard.ok, false);
            assert.match(blockedBoard.text, /Check everos_status\. Do not reapply/);
            attempts.length = 0;
            // Under test: everos_status(project_id="A") bypasses project_use and reaches /api/v3/me.
            const out = await executeNativeTool("everos_status", { project_id: "A" }, { env, config, hostSessionId: sid });
            assert.doesNotMatch(out.text, /Check everos_status\. Do not reapply/);
            assert.ok(attempts.some(u => u.endsWith("/api/v3/me")), `${host} native everos_status must hit /api/v3/me, got: ${attempts}`);
            assert.deepEqual(store.readStateDetail(config.dataDir, sid), before);
          } else if (!options.embedded) {
            const { createServer } = await import("node:http");
            const { spawn } = await import("node:child_process");
            const { once } = await import("node:events");
            const seenPaths = [];
            const srv = createServer((req, res) => {
              seenPaths.push(req.url);
              res.writeHead(200, { "content-type": "application/json" });
              if (req.url === "/api/v3/me") {
                res.end(JSON.stringify({ data: { subject: { id: "u1", name: "Mira" }, space_id: "sp1", projects: [{ id: "A", name: "Atlas", access: "member" }] } }));
              } else if (req.url === "/api/v3/me/assistant-scope") {
                res.end(JSON.stringify({ data: { outside_projects: true, project_modes: {} } }));
              } else {
                res.end(JSON.stringify({ data: { items: [] } }));
              }
            });
            await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
            try {
              const liveUrl = `http://127.0.0.1:${srv.address().port}`;
              const liveEnv = { ...env, EVEROS_URL: liveUrl };
              const liveCfg = loadConfig(liveEnv);
              const liveFacts = {
                upload: false,
                targetPaused: false,
                initialProject: "A",
                destination: "auto",
                connKey: store.connectionKey(liveCfg),
              };
              assert(store.writeState(liveCfg.dataDir, sid, liveFacts));
              const liveBefore = store.readStateDetail(liveCfg.dataDir, sid);
              pendingApp(liveCfg, liveUrl);
              assert.equal(records(liveCfg).length, 1);
              const meta =
                host === "codex"
                  ? { "x-codex-turn-metadata": { thread_id: sid } }
                  : { "claudecode/sessionId": sid };
              const callBridge = async (toolName, toolArgs) => {
                const child = spawn(
                  process.execPath,
                  [fileURLToPath(new URL("mcp.js", root))],
                  { env: liveEnv, cwd: home, timeout: 8000 },
                );
                let stdout = "";
                let stderr = "";
                child.stdout.on("data", chunk => { stdout += chunk; });
                child.stderr.on("data", chunk => { stderr += chunk; });
                const closed = once(child, "close");
                child.stdin.end(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: toolName, arguments: toolArgs, _meta: meta },
                  }) + "\n",
                );
                const [status] = await closed;
                assert.equal(status, 0, stderr);
                return JSON.parse(stdout).result;
              };
              // Control: normal project tool IS blocked by the real pending application.
              const blockedBoard = await callBridge("board", { project_id: "A" });
              assert.equal(blockedBoard.isError, true);
              assert.match(blockedBoard.content[0].text, /Check everos_status\. Do not reapply/);
              // Under test: everos_status(project_id="A") bypasses project_use and reaches /api/v3/me.
              const statusRes = await callBridge("everos_status", { project_id: "A" });
              const text = statusRes.content[0].text;
              assert.doesNotMatch(text, /Check everos_status\. Do not reapply/);
              const parsed = JSON.parse(text);
              assert.equal(parsed.connection, "verified");
              assert.equal(parsed.upload, false);
              assert.equal(parsed.capture, "paused");
              assert.equal(parsed.recall, "paused");
              assert.equal(parsed.session_project, "A");
              assert.ok(seenPaths.includes("/api/v3/me"), `${host} MCP everos_status should reach /api/v3/me even when upload is off`);
              // Verify session state remained unchanged BEFORE cleanup/restore.
              assert.deepEqual(store.readStateDetail(liveCfg.dataDir, sid), liveBefore);
            } finally {
              await new Promise(resolve => srv.close(resolve));
            }
          }
        } finally {
          globalThis.fetch = original;
        }
      }
    }
  });
}

test("session start preserves the privacy gap on a target change and can resume on the original", async (t) => {
  const { env, load } = isolated(t, "codex");
  const { loadConfig } = await load("config");
  const { sessionNotice } = await load("notice");
  const { readState, writeState, connectionKey, ensureConnectionScope } = await load("state");
  const original = loadConfig(env);
  const config = loadConfig({ ...env, EVEROS_URL: "http://127.0.0.1:8902" });
  const id = "before-switch";
  const dir = config.dataDir;
  assert(writeState(dir, id, { upload: true, initialProject: "A", connKey: connectionKey(original) }));
  const attempts = [];
  // A later scope guard can still pause capture. Watch the earlier receipt
  // lookup itself, even when this machine has no pending applications.
  const stat = fs.lstatSync;
  t.after(() => { fs.lstatSync = stat; });
  fs.lstatSync = function (file, ...args) {
    if (String(file).endsWith(".applications")) attempts.push("application lookup");
    return stat.call(this, file, ...args);
  };
  config.fetchImpl = async () => {
    attempts.push("request");
    throw Error("unreachable");
  };
  const notice = () => sessionNotice({ session_id: id }, { config, debug: () => {} });
  assert.equal((await notice()).on, false);
  assert.equal((await notice()).message, null);
  assert.deepEqual(attempts, []);
  assert.equal(readState(dir, id).targetPaused, true);
  assert.equal(readState(dir, id).privacyGen, 1);
  assert(ensureConnectionScope(dir, id, original).ok);
  assert(!readState(dir, id).targetPaused);
  assert.equal(readState(dir, id).protectHistory, true);
});

test("wire failures keep the legacy status while exposing the verified outcome", async () => {
  for (const host of Object.keys(hosts)) {
    const { workspaceFailure, serviceFailure, sessionConflict, recordingDenied, writeRejected } = await import(
      "../" + host + "/" + lib + "service-errors.js"
    );
    for (const [failure, rejected] of [
      [{ status: 403, code: "forbidden" }, true],
      [{ status: 500, code: "failed" }, true],
      [{ status: 503, code: "busy" }, true],
      [{ status: 503 }, false],
      [{ status: 502, code: "proxy" }, false],
      [{ status: 504, code: "timeout" }, false],
      [{ code: "TIMEOUT" }, false],
      [{ code: "CONNECTION_CHANGED" }, true],
      [{ code: "CONNECTION_CHANGED", afterSend: true }, false],
    ]) assert.equal(writeRejected(failure), rejected, host + " " + JSON.stringify(failure));
    const replaced = sessionConflict("replaced", "local");
    assert.equal(replaced.code, "REPLACED_SESSION", host);
    assert.equal(serviceFailure(replaced), "replaced", host);
    assert.equal(sessionConflict("destination_changed", "local").code, "DESTINATION_CHANGED", host);
    assert.equal(recordingDenied("automatic_memory_off", "local").code, "AUTOMATIC_MEMORY_OFF", host);
    for (const [status, code, expected] of [
      [403, "pending_approval", "pending_approval"],
      [403, "denied", "unverified"],
      [401, "expired", "rejected"],
      [429, "busy", "unverified"],
    ]) {
      const { connection, fields } = workspaceFailure({ status, code, message: "private data" });
      assert.equal(connection, expected, host);
      assert.equal(fields.status, status, host);
      assert.doesNotMatch(fields.message, /private data/);
    }
  }
});

test("project status only resumes the corresponding application", async (t) => {
  const { home, load } = isolated(t, "codex");
  const server = "https://project.example",
    web = "https://login.example";
  const env = { HOME: home, EVEROS_CLOUD_URL: server, EVEROS_CLOUD_WEB_URL: web };
  const { loadConfig } = await load("config");
  const config = loadConfig(env);
  const { digest, keepApplication } = await load("pending-join");
  const { records } = await load("application-store");
  const { runWorkspaceTool } = await load("workspace");
  for (const id of ["A", "B"])
    keepApplication(config, {
      server,
      web,
      context: digest(id),
      verifier: digest("proof" + id),
      project: true,
      project_id: id,
    });
  const before = records(config);
  // A changed handoff requires a local decision. No remote verifier is needed.
  env.EVEROS_CLOUD_WEB_URL = "https://other.example";
  const status = async (args) =>
    JSON.parse((await runWorkspaceTool("everos_status", args, { config, env })).text);
  assert.equal((await status({ project_id: "A" })).progress.length, 1);
  assert.equal((await status({ project_id: " " })).progress, undefined);
  assert.equal((await status({})).progress.length, 2);
  assert.deepEqual(records(config), before);
});

test("history import reports only verified counts and identifies failed batches", async (t) => {
  const { env } = isolated(t, "codex");
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = env;
  const { createHistoryHandler } = await import("../core/history/import/consent.mjs");
  for (const host of Object.keys(hosts).filter((id) => hosts[id].foregroundHistory)) {
    for (const state of ["failed", "extracting", "completed", "offline"]) {
      const upload = { total: 1, completed: 1, failed: 0, messages_total: 5, messages_confirmed: 5 };
      const extraction = {
        total: 1,
        completed: +(state === "completed"),
        failed: +(state === "failed"),
        pending: +(state === "extracting"),
      };
      const run = createHistoryHandler({
        host,
        submit: async () => ({
          id: "batch",
          state,
          request_id: "internal",
          upload: { ...upload, internal: 1 },
          extraction: { ...extraction, private: "not for output" },
        }),
      });
      const reply = await run(
        { action: "import", project_id: "A", preview_id: "review", numbers: [1] },
        { sessionId: "active" },
      );
      assert.deepEqual(reply.data, { id: "batch", state, upload, extraction }, reply.message);
      assert.equal(reply.ok, state !== "failed" && state !== "offline");
    }
  }
});
