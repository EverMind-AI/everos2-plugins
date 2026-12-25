import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { KEY, startFakeEngine } from "../../claude-code/tests/helpers/fake-engine.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function hook(input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "hooks/scripts/recall.js")], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (code) => { try { assert.equal(code, 0, stderr); resolve(JSON.parse(stdout)); } catch (error) { reject(error); } });
    child.stdin.end(JSON.stringify(input));
  });
}

test("AGY registers five slash skills whose raw host inputs terminate locally and sync excludes controls", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-agy-menu-"));
  const engine = await startFakeEngine();
  const env = { HOME: home, PLUGIN_DATA: path.join(home, "data"), CLAUDE_PLUGIN_DATA: path.join(home, "data"), EVEROS_AUTH__CLIENT_CONFIG: path.join(home, "client.json"), EVEROS_PLUGIN_CONFIG: path.join(home, "plugin.json"), EVEROS_PLUGIN_MEMORY: "all", EVEROS_URL: engine.url, EVEROS_KEY: KEY };
  const transcript = path.join(home, "transcript_full.jsonl");
  const rows = [];
  const append = (type, content) => {
    rows.push({ step_index: rows.length, type, content, created_at: new Date(1797390000000 + rows.length * 1000).toISOString() });
    fs.writeFileSync(transcript, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };
  const invoke = async (name, conversationId = "agymenu") => {
    append("USER_INPUT", `/everos-${name}`);
    const result = await hook({ conversationId, cwd: home, workspacePaths: [home], transcriptPath: transcript, initialNumSteps: rows.length, invocationNum: 0, lastUserInput: `/everos-${name}` }, env);
    assert.equal(result.terminationBehavior, "terminate");
    assert.equal(result.injectSteps.length, 1);
    assert.ok(result.injectSteps[0].errorMessage?.userMessage);
    return result.injectSteps[0].errorMessage.userMessage;
  };
  try {
    for (const name of ["off", "on", "personal", "status", "sync", "web"]) {
      const skill = fs.readFileSync(path.join(root, "skills", `everos-${name}`, "SKILL.md"), "utf8");
      assert.match(skill, new RegExp(`^---\\nname: everos-${name}\\n`));
      assert.doesNotMatch(skill, /disable-slash-command: true/);
    }
    append("USER_INPUT", "before installation"); append("PLANNER_RESPONSE", "old answer");
    assert.match(await invoke("off"), /upload is off/);
    const requestCount = engine.requests.length;
    assert.match(await invoke("status"), /upload is off/);
    assert.equal(engine.requests.length, requestCount, "off status must not call the server");
    append("USER_INPUT", "private gap"); append("PLANNER_RESPONSE", "private answer");
    assert.match(await invoke("on"), /upload is on/);
    assert.equal(engine.only("POST", "/api/v3/memories/add").length, 0);
    assert.match(await invoke("personal"), /personal-only/);
    assert.match(await invoke("sync"), /synced 4 of 4 local messages/);
    const first = engine.only("POST", "/api/v3/memories/add").at(-1).body.messages;
    assert.deepEqual(first.map((m) => m.content), ["before installation", "old answer", "private gap", "private answer"]);
    assert.match(await invoke("sync"), /synced 4 of 4 local messages/);
    assert.deepEqual(engine.only("POST", "/api/v3/memories/add").at(-1).body.messages, first);
    assert.match(await invoke("off", "other-session"), /upload is off/);
    assert.match(await invoke("status"), /upload is on/);
    assert.equal(engine.only("POST", "/api/v3/memories/search").length, 0, "controls never trigger recall");
  } finally { await engine.close(); fs.rmSync(home, { recursive: true, force: true }); }
});
