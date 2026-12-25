import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sandbox } from "../claude-code/tests/helpers/run-hook.js";
import { KEY, startFakeEngine } from "../claude-code/tests/helpers/fake-engine.js";

const installer = fileURLToPath(new URL("../scripts/install.mjs", import.meta.url));
const names = ["everos-manage", "handoff", "project-memory", "import-history"];

function desktop(host) {
  const { home } = sandbox({ client: null });
  const dir = path.join(home, host === "workbuddy" ? ".workbuddy-ai" : ".qwenworkcn");
  const skill = (name, file = "SKILL.md") => path.join(dir, "skills", name, file);
  const env = { PATH: process.env.PATH, HOME: home };
  function run(action, ok = true) {
    const cmd = spawnSync(process.execPath, [installer, action, "--hosts", host], { env, encoding: "utf8" });
    assert.equal(cmd.status, ok ? 0 : 1, cmd.stdout + cmd.stderr);
    const report = JSON.parse(cmd.stdout).hosts[host];
    assert.equal(report.ok, ok);
    return report;
  }
  return { dir, skill, env, run };
}

for (const host of ["workbuddy", "qwenwork"]) {
  test(host + " installs the four skills and runs preview under its own identity", async t => {
    const { skill, env, run } = desktop(host);
    run("install");
    assert.equal(run("check").skillsReady, true);
    fs.renameSync(path.dirname(skill("handoff")), path.join(env.HOME, "moved"));
    assert.equal(run("check", false).skillsReady, false);
    run("update");
    assert.equal(run("check").skillsReady, true);
    for (const name of names) {
      const text = fs.readFileSync(skill(name), "utf8");
      assert.match(text, new RegExp("^name: " + name + "$", "m"));
      if (host === "qwenwork") assert.match(text, /^user-invocable: true$/m);
      if (name === "everos-manage") {
        assert.match(text, /everos <cmd>/);
        assert.doesNotMatch(text, /Codex hook review|side panel in Codex/);
      }
      if (name === "project-memory") assert.match(text, /memory_search\(project_id=id/);
      if (name === "handoff") assert.match(text, /task_handoff/);
      if (name === "import-history") {
        assert.ok(text.includes("--host " + host));
        assert.doesNotMatch(text, /--host claude-code/);
        assert.ok(text.includes("--source workbuddy"));
        assert.ok(text.includes("--source qwenwork"));
        assert.ok(text.includes("Run start and resume in the foreground"));
        assert.ok(!text.includes("Upload continues in a local background worker"));
      }
    }
    const engine = await startFakeEngine();
    t.after(() => engine.close());
    const config = path.join(env.HOME, ".config/everos2/assistants", host);
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, "client.json"), JSON.stringify({ url: engine.url, key: KEY, subject: "alice" }));
    // The fixture engine predates batch imports. A real preview must reach
    // its read-only capability check without creating an upload.
    await assert.rejects(promisify(execFile)(process.execPath, [
      skill("import-history", "scripts/history.mjs"), "preview", "--host", host,
      "--workspace", env.HOME, "--days", "2",
    ], { cwd: env.HOME, env }), /upgrade for history import tasks/);
    assert.deepEqual(engine.requests.map(r => [r.method, r.path]), [["GET", "/api/v3/me"], ["GET", "/api/v3/imports"]]);
    run("uninstall");
    for (const name of names) assert.equal(fs.existsSync(skill(name)), false);
  });

  test(host + " protects user skills, edited files and symlinks", () => {
    const { dir, skill, run } = desktop(host);
    const conflict = skill("project-memory");
    fs.mkdirSync(path.dirname(conflict), { recursive: true });
    fs.writeFileSync(conflict, "personal");
    run("install", false);
    assert.equal(fs.readFileSync(conflict, "utf8"), "personal");
    assert.equal(fs.existsSync(skill("handoff")), false);
    assert.equal(fs.existsSync(path.join(dir, "settings.json")), false);
    fs.renameSync(path.dirname(conflict), path.dirname(skill("other")));
    fs.symlinkSync(path.dirname(skill("other")), path.dirname(conflict));
    run("install", false);
    fs.unlinkSync(path.dirname(conflict));
    run("install");
    fs.appendFileSync(skill("handoff"), "my edit");
    assert.equal(run("check", false).skillsReady, false);
    run("update", false);
    fs.writeFileSync(skill("project-memory", "notes.txt"), "retain");
    const report = run("uninstall");
    assert.equal(report.preserved.length, 2);
    assert.match(fs.readFileSync(skill("handoff"), "utf8"), /my edit$/);
    assert.equal(fs.readFileSync(skill("other"), "utf8"), "personal");
    assert.equal(fs.readFileSync(skill("project-memory", "notes.txt"), "utf8"), "retain");
    assert.equal(fs.existsSync(skill("import-history")), false);
  });

  test(host + " rolls back skills if host configuration fails", () => {
    const { dir, skill, run } = desktop(host);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "settings.json"), "invalid");
    run("install", false);
    for (const name of names) assert.equal(fs.existsSync(skill(name)), false);
    fs.writeFileSync(path.join(dir, "settings.json"), "{}");
    run("install");
    fs.writeFileSync(path.join(dir, "settings.json"), "invalid");
    run("uninstall", false);
    for (const name of names) assert.ok(fs.existsSync(skill(name)));
  });
}
