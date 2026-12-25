import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hosts, entries, lib } from "../build/plugin-registry.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const desktopConfigs = {
  workbuddy: ".workbuddy-ai/mcp.json",
  doubaowork: ".local/share/everos2/doubaowork-desktop/mcp.json",
  qwenwork: ".qwenworkcn/everos-runtime/mcp.json",
};
const desktops = Object.keys(hosts).filter(name => hosts[name].managed);

test("filtering connection prompts and natural language controls are independent host capabilities", async () => {
  // Keep the existing behavior pinned while exercising every new registration.
  for (const name of ["claude-code", "codex", "cursor", "antigravity", "opencode", "pi", "dsh", "workbuddy", "qwenwork", "doubaowork"]) {
    const controls = ["claude-code", "codex"].includes(name);
    const desktop = ["workbuddy", "qwenwork", "doubaowork"].includes(name);
    assert.equal(!!hosts[name].controls, controls, name);
    assert.equal(!!hosts[name].filterSetup, controls || desktop, name);
    if (desktop) {
      assert.notEqual(hosts[name].history, false, name);
      assert.equal(hosts[name].foregroundHistory, true, name);
    }
  }
  for (const [name, binding] of Object.entries(hosts)) {
    const controls = !!binding.controls;
    const protect = !!binding.filterSetup;
    assert.equal(entries(name).get(lib + "command-input.js"), "core/tools/command-input.js");
    const { setupRequest, parseCommand } = await import(pathToFileURL(path.join(source, name, lib, "command-input.js")));
    assert.equal(setupRequest("Please connect me to EverOS"), protect, name);
    assert.equal(setupRequest("Please connect me to EverOS", !protect), !protect, name);
    assert.equal(setupRequest("Please explain the project"), false, name);
    assert.equal(parseCommand("everos pause")?.name, controls ? "pause" : undefined, name);
    assert.equal(parseCommand("everos resume")?.name, controls ? "resume" : undefined, name);
    assert.equal(parseCommand("everos off")?.name, "off", name);
  }
});

test("every managed host has an independent installation test", () => {
  assert.deepEqual(desktops.toSorted(), Object.keys(desktopConfigs).sort());
});

for (const name of desktops) {
  test(name + " installs from its own directory and keeps a standalone runtime", async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "everos-isolated-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const root = path.join(home, "plugins");
    const dir = path.join(root, name);
    fs.cpSync(path.join(source, name), dir, { recursive: true,
      filter: file => !["node_modules", "tests"].includes(path.basename(file)) });
    const env = { HOME: home, PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: home };
    const run = (action) => execFileSync(process.execPath, ["--input-type=module", "-e",
      'import { configure } from "./install.mjs"; if (!configure(process.argv[1], process.argv[2]).ok) process.exit(1);',
      action, name === "qwenwork" ? root : dir], { env, cwd: dir, timeout: 10000 });
    // A host-only archive needs the common installer but no marketplace or sibling plugin.
    fs.mkdirSync(path.join(root, "scripts"));
    fs.copyFileSync(path.join(source, "scripts/install.mjs"), path.join(root, "scripts/install.mjs"));
    const cli = action => execFileSync(process.execPath, ["scripts/install.mjs", action, "--hosts", name],
      { env, cwd: root, timeout: 10000, stdio: "pipe" });
    cli("install");
    run("update"); // Keep supporting the pre-existing configure() calling convention.
    run("check");
    const module = path.join(dir, lib, "command-input.js");
    fs.renameSync(module, module + ".missing");
    assert.throws(() => cli("update"), "an incomplete update must leave the installed copy intact");
    fs.renameSync(module + ".missing", module);
    cli("check");
    const file = desktopConfigs[name];
    const runtime = path.dirname(JSON.parse(fs.readFileSync(path.join(home, file))).mcpServers.everos.args[0]);
    assert.equal(fs.readFileSync(path.join(runtime, "INSTALL.md"), "utf8"),
      fs.readFileSync(path.join(dir, "INSTALL.md"), "utf8"));
    const installedWorker = path.join(runtime, "skills/import-history/scripts/history.mjs");
    fs.renameSync(installedWorker, installedWorker + ".missing");
    assert.throws(() => cli("check"), "missing MCP history worker must fail the installed check");
    fs.renameSync(installedWorker + ".missing", installedWorker);
    cli("check");
    fs.renameSync(root, root + ".removed");
    const local = file => import(pathToFileURL(path.join(runtime, lib, file)));
    const constants = await local("constants.js");
    assert.equal(constants.AGENT_NAME, name);
    assert.equal(constants.SESSION_CONTROLS, !!hosts[name].controls);
    assert.equal(constants.FILTER_SETUP, !!hosts[name].filterSetup);
    assert.equal(constants.HISTORY_IMPORT, hosts[name].history !== false);
    const entry = "skills/import-history/scripts/history.mjs";
    const worker = await import(pathToFileURL(path.join(runtime, entry)));
    const tool = worker.createProjectHistory({ host: name, ask: () => { throw Error("unexpected dialog"); } });
    assert.equal(tool.tool.name, "everos_project_history");
    assert.match(execFileSync(process.execPath, [entry, "--help"], { cwd: runtime, env, encoding: "utf8" }), /--source HOST/);
    const { setupRequest, parseCommand } = await local("command-input.js");
    assert.equal(setupRequest("Install EverOS"), constants.FILTER_SETUP);
    assert.equal(parseCommand("everos pause")?.name, constants.SESSION_CONTROLS ? "pause" : undefined);
    const { inspectAutomation } = await local("automation.js");
    const status = inspectAutomation({ lang: "en" });
    assert.equal(status.automation.installation, "present");
    assert.equal(status.hooks, "not_verified");
    assert.doesNotMatch(status.hookGuide, /Claude Code|Codex/);
    const request = JSON.stringify({ jsonrpc:"2.0", id:1, method:"tools/list", params:{} }) + "\n";
    const reply = execFileSync(process.execPath, ["mcp.js"], { cwd:runtime, env, input:request, timeout:10000 });
    assert.ok(JSON.parse(reply).result.tools.some(tool => tool.name === "everos_join"));
    fs.renameSync(root + ".removed", root);
    run("uninstall");
  });
}
