import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assistants, historyHosts, hosts as registry } from "../build/plugin-registry.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const hosts = Object.keys(registry);

function promptCommand(dir) {
  const spec = JSON.parse(fs.readFileSync(path.join(dir, "hooks/automation.json"), "utf8"));
  const entry = spec.commands?.UserPromptSubmit ?? "recall.js";
  return [path.join("hooks/scripts", entry), "UserPromptSubmit"];
}

function isolated(t, names, checkout = false) {
  // Match process.cwd() when macOS routes the temp directory through /var.
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "everos-standalone-")));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const dir = temp;
  if (checkout) fs.copyFileSync(path.resolve(root, "package.json"), path.join(temp, "package.json"));
  for (const name of names) {
    fs.cpSync(path.join(root, name), path.join(dir, name), {
      recursive: true,
      filter: (file) => !["tests", "node_modules"].includes(path.basename(file)),
    });
  }
  return dir;
}

for (const host of historyHosts) {
  test(`${host} history skill executes its standalone bundle outside the checkout`, t => {
    const dir = path.join(isolated(t, [host]), host);
    const skill = path.join(dir, "skills", "import-history");
    assert.ok(fs.readFileSync(path.join(skill, "SKILL.md"), "utf8").includes(`--host ${host}`));
    const result = spawnSync(process.execPath, [path.join(skill, "scripts", "history.mjs"), "--help"], {
      cwd: dir, encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).usage, /preview\|start\|status\|resume/);
  });
}

for (const host of hosts) {
  test(host + " reports installed event handlers separately from live memory", async t => {
    const dir = path.join(isolated(t, [host]), host);
    const lib = path.join(dir, "hooks/scripts/lib");
    const { inspectAutomation } = await import(pathToFileURL(path.join(lib, "automation.js")));
    const check = (...args) => inspectAutomation({ lang:"en" }, ...args);
    const initial = check();
    assert.equal(initial.automation.installation, "present");
    assert.equal(initial.hooks, "not_verified");
    assert.equal(initial.hookGuide, "");
    assert.equal(check({hooks:"not_verified", hookGuide:"Check the host."}).hookGuide, "");
    assert.equal(check({hooks:"trusted"}).hookGuide, "");
    assert.match(check({hooks:"untrusted",hookGuide:"Review in host settings."}).hookGuide, /Review in host/);
    const good = { capture:"observed_in_session", recall:"observed_in_session" };
    assert.equal(check(null, good).hookGuide, "");
    assert.equal(check(null, {capture:"paused", recall:"paused"}).hookGuide, "");
    const one = check(null, { ...good, recall:"not_verified" });
    assert.deepEqual(one.automation.unverified, ["recall"]);
    assert.equal(one.hookGuide, "");
    const native = Boolean(registry[host].native);
    assert.equal(fs.existsSync(path.join(dir, "index.js")), native);
    assert.equal(fs.existsSync(path.join(dir, "mcp.js")), !registry[host].embedded);
    // Ask the packaged tool itself before login, with no access to a host profile.
    const env = { HOME:path.dirname(dir), PATH:path.dirname(dir), EVEROS_NO_BROWSER:"1" };
    const verifyCompact = text => {
      const value = JSON.parse(text);
      assert.equal(value.connection,"not_configured");
      assert.ok(value.automation.loaded_version);
      assert.equal(value.hooks,undefined);
      assert.equal(value.next,undefined);
    };
    const verifyStatus = text => {
      const status = JSON.parse(text.split("\n")[0]);
      assert.equal(status.connection, "not_configured");
      assert.equal(status.automation.installation, "present");
      assert.equal(status.capture, "not_verified");
      assert.equal(status.recall, "not_verified");
      assert.equal(status.hook_guide, undefined);
    };
    if (native) {
      const { executeNativeTool } = await import(pathToFileURL(path.join(lib, "native-tools.js")));
      const result = await executeNativeTool("everos_status", {}, {env,hostSessionId:"session"});
      verifyStatus(result.text);
      const compact = await executeNativeTool("everos_status", {view:"onboarding"}, {env,hostSessionId:"session"});
      verifyCompact(compact.text);
    }
    if (fs.existsSync(path.join(dir, "mcp.js"))) {
      const input = JSON.stringify({ jsonrpc:"2.0", id:1, method:"tools/call",
        params:{ name:"everos_status", arguments:{} } }) + "\n";
      const run = spawnSync(process.execPath, ["mcp.js"], {cwd:dir,env,input,encoding:"utf8",timeout:10000});
      assert.equal(run.status,0,run.stderr);
      const reply = run.stdout.trim().split("\n").map(line => JSON.parse(line)).find(r => r.id === 1);
      verifyStatus(reply.result.content[0].text);
      const compact = spawnSync(process.execPath, ["mcp.js"], {cwd:dir,env,
        input:input.replace('"arguments":{}','"arguments":{"view":"onboarding"}'),encoding:"utf8",timeout:10000});
      assert.equal(compact.status,0,compact.stderr);
      const payload = compact.stdout.trim().split("\n").map(line=>JSON.parse(line)).find(r=>r.id===1);
      verifyCompact(payload.result.content[0].text);
    }
    const entry = native ? "index.js" : promptCommand(dir)[0];
    fs.renameSync(path.join(dir, entry), path.join(dir, entry + ".bak"));
    const broken = check();
    assert.equal(broken.automation.installation, "incomplete");
    assert.doesNotMatch(broken.hookGuide, /INSTALL.md|everos_status/);
    assert.equal(broken.hooks, "not_verified");
  });

  test(`${host} loads from its own directory without sibling plugins or build tools`, async (t) => {
    const dir = path.join(isolated(t, [host]), host);
    const lib = path.join(dir, "hooks/scripts/lib");
    for (const name of fs.readdirSync(lib).filter((name) => name.endsWith(".js"))) {
      await import(pathToFileURL(path.join(lib, name)));
    }
    const { AGENT_NAME } = await import(pathToFileURL(path.join(lib, "constants.js")));
    assert.equal(AGENT_NAME, host);
    const { buildAgentQuery } = await import(pathToFileURL(path.join(lib, "agent-query.js")));
    assert.equal(JSON.parse(buildAgentQuery({ message: "continue", host })).host, host);
    if (registry[host].native) {
      assert.ok((await import(pathToFileURL(path.join(dir, "index.js")))).default);
    } else {
      const hook = spawnSync(process.execPath, promptCommand(dir), {
        cwd: dir, input: "{}", encoding: "utf8", timeout: 5000,
        env: { HOME: path.dirname(dir), PATH: process.env.PATH },
      });
      assert.equal(hook.status, 0, hook.stderr);
    }
  });
}

function checkout(t) {
  const dir = isolated(t, [...Object.keys(assistants), ".claude-plugin", "CONNECT.md", "CONNECT.zh-CN.md"], true);
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.copyFileSync(path.join(root, "scripts/install.mjs"), path.join(dir, "scripts/install.mjs"));
  fs.copyFileSync(path.join(root, "scripts/desktop-skills.mjs"), path.join(dir, "scripts/desktop-skills.mjs"));
  const parser = "scripts/node_modules/acorn";
  fs.cpSync(path.join(root, parser), path.join(dir, parser), { recursive: true });
  const file = "scripts/sync-shared.mjs";
  fs.copyFileSync(path.join(root, file), path.join(dir, file));
  fs.copyFileSync(path.join(root,"scripts/plugin-registry.mjs"),path.join(dir,"scripts/plugin-registry.mjs"));
  for (const source of ["build","ports","core","infra","adapters","compat"]) fs.cpSync(path.join(root,source),path.join(dir,source),{recursive:true});
  const lib = (host, name) => path.join(dir, host, "hooks/scripts/lib", name);
  const run = (...args) => spawnSync(process.execPath, [file, ...args], { cwd: dir, encoding: "utf8" });
  const check = run("--check");
  assert.equal(check.status, 0, check.stderr);
  return { dir, lib, run };
}

test("dropping a module or the worker from a desktop runtime fails the build check", t => {
  const { dir, run } = checkout(t);
  for (const host of hosts.filter(name => registry[name].managed)) {
    const file = path.join(dir, host, "runtime.mjs");
    const source = fs.readFileSync(file, "utf8");
    for (const module of ["hooks/scripts/lib/agent-query.js", "skills/import-history/scripts/history.mjs"]) {
      assert.ok(source.includes(module), module);
      fs.writeFileSync(file, source.replace(module, "missing"));
      const result = run("--check");
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes("Stale " + host + "/runtime.mjs"), result.stderr);
    }
    fs.writeFileSync(file, source);
  }
});

test("only canonical edits feed standalone builds and host identity stays local", t => {
  const {dir,lib,run} = checkout(t);
  const source = path.join(dir,"ports/constants.js");
  const local = lib("pi","constants.js");
  const before = fs.readFileSync(local,"utf8");
  const marker = "\n// shared setting\n";
  fs.appendFileSync(source, marker);
  assert.equal(run("--check").status,1);
  assert.equal(fs.readFileSync(local,"utf8"),before);
  assert.equal(run("--build").status,0);
  assert.equal(fs.readFileSync(local,"utf8"),before + marker);
  assert.equal(run("--check").status,0);
  fs.appendFileSync(local,"// unauthorized copy\n");
  assert.equal(run().status,1);
  assert.equal(run("--from","pi","constants.js").status,1);
  assert.equal(run("--build").status,0);
  assert.equal(fs.readFileSync(local,"utf8"),before + marker);
});

test("core cannot depend directly on generated files or service and host implementations", t => {
  const {dir,run}=checkout(t);
  const source = path.join(dir,"core/onboarding/onboarding-outcome.js");
  const original = fs.readFileSync(source,"utf8");
  for (const path of ["../../adapters/services/service.js","../../infra/config.js","../../codex/hooks/scripts/lib/state.js"]) {
    fs.writeFileSync(source, original + '\nimport "' + path + '";\n');
    const result = run("--build");
    assert.equal(result.status,1);
    assert.match(result.stderr,/Core dependency must use a port/);
  }
});

test("an assistant cannot import another host or build from its installed files", t => {
  const { dir, run } = checkout(t);
  const adapter = path.join(dir, "adapters/hosts/cursor/transcript.js");
  const initial = fs.readFileSync(adapter, "utf8");
  for (const specifier of ["../codex/transcript.js", "../../../codex/hooks/scripts/lib/transcript.js"]) {
    fs.writeFileSync(adapter, initial + '\nimport "' + specifier + '";');
    const result = run("--build");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Assistant boundary/);
  }
  fs.writeFileSync(adapter, initial);
  const shared = path.join(dir, "adapters/hosts/common/host-input.js");
  const original = fs.readFileSync(shared, "utf8");
  fs.appendFileSync(shared, '\nimport "../codex/transcript.js";');
  assert.match(run("--check").stderr, /Assistant boundary/);
  fs.writeFileSync(shared, original);
  const registry = path.join(dir, "build/plugin-registry.mjs");
  const source = fs.readFileSync(registry, "utf8");
  for (const src of ["adapters/hosts/codex/transcript.js", "codex/hooks/scripts/lib/transcript.js"]) {
    fs.writeFileSync(registry, source.replace("  bindHost(items, host);",
      '  bindHost(items, host);\n  if (host === "cursor") items.set(lib + "transcript.js", "' + src + '");'));
    const result = run("--build");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Assistant boundary/);
  }
});

test("all JS assistants get the shared writer and unclassified files prevent partial builds", t => {
  const {dir,lib,run}=checkout(t);
  const marker="\n// generic change\n";
  const file="generic-capture.js";
  fs.appendFileSync(path.join(dir,"core/memory",file),marker);
  const extra=lib("pi","forgotten.js");
  fs.writeFileSync(extra,"export {};");
  assert.equal(run("--build").status,1);
  assert.ok(!fs.readFileSync(lib("cursor",file),"utf8").includes(marker));
  fs.unlinkSync(extra);
  fs.unlinkSync(lib("dsh",file));
  assert.equal(run("--build").status,0);
  for (const host of hosts) {
    assert.ok(fs.readFileSync(lib(host, file), "utf8").includes(marker), host);
  }
  assert.ok(!fs.existsSync(lib("codex", "generic-transcript.js")));
  assert.equal(run("--check").status,0);
});

test("the handoff skill ships standalone across all plugins and syncs MCP and native variants separately", (t) => {
  const { dir, run } = checkout(t);
  const file = (host) => path.join(dir, host, "skills", "handoff", "SKILL.md");
  const mcpSource = fs.readFileSync(file("codex"), "utf8");
  const nativeSource = fs.readFileSync(file("opencode"), "utf8");
  assert.match(mcpSource, /^name: handoff$/m);
  assert.match(nativeSource, /^name: handoff$/m);
  assert.match(nativeSource, /everos_board/);
  assert.match(nativeSource, /everos_task_handoff/);
  for (const host of ["claude-code", "cursor", "antigravity"]) {
    assert.equal(fs.readFileSync(file(host), "utf8"), mcpSource);
  }
  for (const host of ["pi", "dsh"]) {
    assert.equal(fs.readFileSync(file(host), "utf8"), nativeSource);
  }
  fs.appendFileSync(path.join(dir,"adapters/hosts/mcp/skills/handoff/SKILL.md"), "\nMCP drift.\n");
  assert.equal(run("--check").status, 1);
  assert.equal(run("--build").status, 0);
  assert.equal(fs.readFileSync(file("cursor"), "utf8"), fs.readFileSync(file("codex"), "utf8"));
  assert.equal(fs.readFileSync(file("pi"), "utf8"), nativeSource);
  fs.appendFileSync(path.join(dir,"adapters/hosts/native/skills/handoff/SKILL.md"), "\nNative drift.\n");
  assert.equal(run("--check").status, 1);
  assert.equal(run("--build").status, 0);
  assert.equal(fs.readFileSync(file("opencode"), "utf8"), fs.readFileSync(file("pi"), "utf8"));
  assert.equal(fs.readFileSync(file("dsh"), "utf8"), fs.readFileSync(file("pi"), "utf8"));
  assert.equal(run("--check").status, 0);
});

test("the everos-manage skill syncs MCP and native variants separately and matches Hermes", (t) => {
  const { dir, run } = checkout(t);
  const name = "skills/everos-manage/SKILL.md";
  const read = (host) => fs.readFileSync(path.join(dir, host, name), "utf8");
  const mcp = read("codex");
  const native = read("opencode");
  assert.match(mcp, /^name: everos-manage$/m);
  assert.match(native, /^name: everos-manage$/m);
  assert.match(mcp, /memory_purge/);
  assert.match(native, /everos_memory_purge/);
  const onboarding = fs.readFileSync(path.join(dir, "adapters/hosts/common/onboarding.md"), "utf8").trim();
  for (const host of Object.keys(assistants)) {
    const text = read(host);
    assert.ok(text.includes(onboarding), host);
    assert.ok(text.includes('view="onboarding"'), host);
    assert.ok(fs.readFileSync(path.join(root, host, "INSTALL.md"), "utf8").includes('view="onboarding"'), host);
    assert.doesNotMatch(text, /\{\{onboarding\}\}/);
  }
  assert.ok(onboarding.includes('everos_status(purpose="continue", project_id=<verified ID>)'));
  assert.equal(fs.readFileSync(path.join(root, "hermes", name), "utf8"), native);
  assert.equal(
    fs.readFileSync(path.join(root, "hermes/skills/handoff/SKILL.md"), "utf8"),
    fs.readFileSync(path.join(root, "opencode/skills/handoff/SKILL.md"), "utf8"),
  );
  assert.equal(
    fs.readFileSync(path.join(root, "hermes/skills/project-memory/SKILL.md"), "utf8"),
    fs.readFileSync(path.join(root, "opencode/skills/project-memory/SKILL.md"), "utf8"),
  );
  fs.appendFileSync(path.join(dir, "adapters/hosts/native", name), "\nNative only.\n");
  assert.equal(run("--check").status, 1);
  assert.equal(run("--build").status, 0);
  assert.equal(read("opencode"), read("pi"));
  assert.equal(read("dsh"), read("pi"));
  assert.equal(read("codex"), mcp);
  assert.equal(run("--check").status, 0);
});

test("the native project skill syncs without changing the MCP instructions", (t) => {
  const { dir, run } = checkout(t);
  const name = "skills/project-memory/SKILL.md";
  const read = (host) => fs.readFileSync(path.join(dir, host, name), "utf8");
  const mcp = read("codex");
  fs.appendFileSync(path.join(dir, "adapters/hosts/native", name), "\nNative only.\n");
  assert.equal(run("--check").status, 1);
  assert.equal(run("--build").status, 0);
  assert.equal(read("opencode"), read("pi"));
  assert.equal(read("dsh"), read("pi"));
  assert.equal(read("codex"), mcp);
  assert.equal(run("--check").status, 0);
});

for (const host of hosts) {
  test(host + " renders attached picture text once with the parent episode", async () => {
    const { render } = await import(pathToFileURL(path.join(root, host, "hooks/scripts/lib/render.js")));
    const { block } = render([
      { id: "one", type: "episode", content: "The trip to Hangzhou.", related_pictures: [{ id: "p", content: "Pagoda sign OCR 1984" }] },
      { id: "two", type: "episode", content: "Another memory.", related_pictures: [{ id: "p", reference_only: true }] },
    ]);
    assert.equal(block.split("Pagoda sign OCR 1984").length, 2);
    assert.ok(block.includes("Hangzhou"));
  });
}

test("the packaged sync CLI and its historical module paths work without any checkout", async t => {
  const dir = isolated(t, ["scripts/history"]);
  const entry = "scripts/history/index.mjs";
  const run = spawnSync(process.execPath, [entry, "--help"], { cwd: dir, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /everos sync/);
  for (const file of fs.readdirSync(path.join(dir, "scripts/history"))) {
    if (!file.endsWith(".mjs") || file === "index.mjs") continue;
    const api = await import(pathToFileURL(path.join(dir, "scripts/history", file)));
    assert.ok(Object.keys(api).length, file);
  }
});

test("the loaded release comes from running code even if a manifest changed before startup", async t => {
  const dir = isolated(t, ["claude-code"]);
  const manifest = path.join(dir, "claude-code/package.json");
  const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const installed = { ...pkg, version: "99.0.0" };
  fs.writeFileSync(manifest, JSON.stringify(installed));
  const lib = path.join(dir, "claude-code/hooks/scripts/lib");
  const { inspectAutomation } = await import(pathToFileURL(path.join(lib, "automation.js")));
  const { pluginVersion } = await import(pathToFileURL(path.join(lib, "installation.js")));
  const check = () => inspectAutomation({ lang: "en" }).automation;
  assert.equal(check().loaded_version, pkg.version);
  assert.equal(pluginVersion(), installed.version);
  // Even a local-only status with no host diagnostics must describe the code
  // currently serving this conversation, not the new release on disk.
  const { runWorkspaceTool } = await import(pathToFileURL(path.join(lib, "workspace.js")));
  const { loadConfig } = await import(pathToFileURL(path.join(lib, "config.js")));
  const env = { HOME:dir };
  const answer = await runWorkspaceTool("everos_status", {}, { config:loadConfig(env), env });
  const status = JSON.parse(answer.text);
  assert.equal(status.version, pkg.version);
  assert.equal(status.automation.loaded_version, pkg.version);
  assert.equal(status.automation.disk_version, installed.version);
  assert.equal(check().installation, "reload_required");
  fs.writeFileSync(manifest, JSON.stringify(pkg));
  assert.equal(check().installation, "present");
  fs.writeFileSync(manifest, JSON.stringify({ ...pkg, version: 1234 }));
  assert.equal(check().installation, "incomplete");
});

test("a release updates the guides, every package and the marketplace together", t => {
  const { dir, run, lib } = checkout(t);
  const file = path.resolve(dir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  const version = "99.0.0-dev.10";
  fs.writeFileSync(file, JSON.stringify({ ...pkg, version }));
  assert.notEqual(run("--check").status, 0);
  assert.equal(run("--build").status, 0);
  const read = name => fs.readFileSync(path.join(dir, name), "utf8");
  for (const host of hosts) {
    assert.equal(JSON.parse(read(host + "/package.json")).version, version);
    assert.ok(fs.readFileSync(lib(host, "installation.js"), "utf8").includes(JSON.stringify(version)));
  }
  for (const manifest of ["claude-code/.claude-plugin/plugin.json", "codex/.codex-plugin/plugin.json",
    "cursor/.cursor-plugin/plugin.json", "antigravity/plugin.json"]) {
    assert.equal(JSON.parse(read(manifest)).version, version);
  }
  for (const guide of ["CONNECT.md", "CONNECT.zh-CN.md"]) assert.ok(read(guide).includes(version));
  assert.equal(JSON.parse(read(".claude-plugin/marketplace.json")).plugins[0].version, version);
  assert.ok(read("hermes/plugin.yaml").includes("version: " + version + "\n"));
  assert.equal(run("--check", "--after", "99.0.0-dev.9").status, 0);
  for (const prior of [version, "99.0.0-dev.11", "99.0.0", "100.0.0", "1.2", "1.2.3\n"]) {
    assert.notEqual(run("--check", "--after", prior).status, 0);
  }
  fs.writeFileSync(file, JSON.stringify({ ...pkg, version: "bad" }));
  assert.notEqual(run("--build").status, 0);
  assert.equal(JSON.parse(read("pi/package.json")).version, version);
});

test("connection guidance applies before installation, including a blocked first chat", () => {
  const guide = name => fs.readFileSync(path.join(root, name), "utf8");
  const en = guide("CONNECT.md").split("## 1.")[0];
  const zh = guide("CONNECT.zh-CN.md").split("## 1.")[0];
  assert.match(en, /quietly.*installation/i);
  assert.match(zh, /静默.*安装/);
  assert.match(en, /one next action/i);
  assert.match(zh, /下一步该做的一件事/);
  assert.match(en, /verified result/i);
  assert.match(zh, /已核实的结果/);
  const desktop = guide("claude-code/INSTALL.md").split("**Desktop")[1].split("**Interactive")[0].replace(/\s+/g, " ");
  assert.match(desktop, /new chat/i);
  assert.match(desktop, /original connection message/i);
  assert.match(desktop, /unsubmitted/i);
  const terminal = guide("claude-code/INSTALL.md").split("**Interactive terminal, ");
  assert.match(terminal[1], /first install.*sleep 5.*step 3.*recovery/s);
  assert.doesNotMatch(terminal[1], /Once Claude Code shows|提示插件已启用后|稍等|轮询/);
  assert.match(terminal[1], /run_in_background.*false.*wait for.*finish/is);
  assert.match(terminal[2], /Never repeat.*notification/is);
  assert.match(terminal[2], /recovery.*\/reload-plugins.*then send “Continue”/s);
  assert.match(terminal[2], /输入.*\/reload-plugins.*回复.*继续/);
  assert.doesNotMatch(desktop, /sleep 5/);
  assert.match(en, /no progress messages/i);
  assert.match(zh, /不发进度消息/);
  assert.match(guide("claude-code/INSTALL.md"), /tool calls only/i);
  for (const file of ["CONNECT.md", "CONNECT.zh-CN.md"]) {
    const verify = guide(file).split("## 4.")[1].split("## 5.")[0];
    assert.ok(verify.includes('everos_status(purpose="status")'));
    assert.ok(verify.includes('everos_status(purpose="continue")'));
    assert.match(verify, /I’ve confirmed|连接好了/);
  }
});

test("the onboarding index links once to each standalone guide, including native providers", () => {
  const index = fs.readFileSync(path.join(root, "CONNECT.md"), "utf8");
  const translation = fs.readFileSync(path.join(root, "CONNECT.zh-CN.md"), "utf8");
  const links = [...index.matchAll(/\]\(https:\/\/github\.com\/EverMind-AI\/everos2-plugins\/blob\/main\/([a-z0-9-]+)\/INSTALL\.md\)/g)].map(match => match[1]);
  assert.deepEqual(links.sort(), Object.keys(assistants).sort());
  assert.match(index, /\]\(CONNECT\.zh-CN\.md\)/);
  assert.match(translation, /\]\(CONNECT\.md\)/);
  for (const doc of [index, translation]) {
    assert.deepEqual([...doc.matchAll(/^## (\d+)\. /gm)].map(m => m[1]), ["1", "2", "3", "4", "5"]);
    assert.deepEqual([...doc.matchAll(/<a name="([^"]+)"><\/a>/g)].map(m => m[1]),
      ["overview", "prepare", "connect", "verify"]);
    assert.ok(doc.includes('everos_status(purpose="continue", project_id=<verified ID>)'));
  }
  const structure = text => text.split("\n").map(line => [
    line.match(/^(?:#+ \d*\.?|- |$)/)?.[0], line.match(/\x60[^\x60]+\x60/g), line.match(/https:[^)]+/g),
  ]);
  assert.deepEqual(structure(translation), structure(index));
  for (const text of [index, translation]) {
    assert.match(text, /`automation\.loaded_version`/);
    const step3 = text.split("## 3.")[1].split("## 4.")[0];
    const submit = step3.indexOf('`action="join"`');
    assert.ok(submit >= 0 && step3.indexOf("`joined`") > submit);
    assert.ok(step3.includes("`everos_join`"));
    const finalStep = text.split("## 5.")[1];
    assert.ok(finalStep.includes('`source_status="empty"`'));
    assert.ok(finalStep.includes("`project_modes`"));
    const offer = finalStep.indexOf("`welcome.history`");
    assert.ok(offer >= 0 && offer < finalStep.indexOf("`everos_project_history("));
  }
  assert.match(index, /Track approval yourself/);
  assert.match(translation, /由你跟进审批/);
  for (const host of links) {
    const guide = fs.readFileSync(path.join(root, host, "INSTALL.md"), "utf8");
    for (const step of ["everos_join", "everos_status", "automation.loaded_version", "CONNECT.md"]) {
      assert.ok(guide.includes(step), host + ": " + step);
    }
    assert.deepEqual([...guide.matchAll(/^## (\d+)\. /gm)].map(m => m[1]), ["1", "2", "3", "4"], host);
    assert.doesNotMatch(guide, /node (?:\.\/)?mcp\.js|trusted_hash|jsonrpc|invite\.txt/);
    if (host === "claude-code") {
      assert.match(guide, /Desktop.*Reload cannot add a plugin MCP server/);
      assert.match(guide, /Interactive terminal/);
      assert.match(guide, /--keep-data/);
    }
    if (host === "codex") {
      assert.match(guide, /Settings → Hooks/);
      assert.match(guide, /\/hooks → EverOS/);
    }
    if (registry[host]?.managed) {
      for (const step of ["check", "install", "update"]) {
        assert.ok(guide.includes("node scripts/install.mjs " + step + " --hosts " + host), host + ": " + step);
      }
    }
  }
});

test("unregistered packages and adapters fail the normal build check", t => {
  const { dir, run } = checkout(t);
  for (const file of ["other/package.json", "adapters/hosts/other/automation.json", "adapters/hosts/other/index.js"]) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "{}");
    for (const mode of ["--check", "--build"]) {
      const result = run(mode);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Unregistered assistant.*other/);
    }
    fs.unlinkSync(full);
  }
});

test("incomplete bilingual onboarding feedback stops the build before distribution", t => {
  const { dir, run } = checkout(t);
  const file = path.join(dir, "core/onboarding/feedback-text.js");
  const source = fs.readFileSync(file, "utf8");
  for (const broken of ["delete ONBOARDING_TEXT.fresh;", 'ONBOARDING_TEXT.fresh[1] = " ";']) {
    fs.writeFileSync(file, source + "\n" + broken);
    const result = run("--build");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Incomplete onboarding feedback: fresh/);
  }
});

test("invalid assistant registrations fail before writing any distribution", t => {
  const { dir, run } = checkout(t);
  const file = path.join(dir, "build/plugin-registry.mjs");
  const manifest = fs.readFileSync(file, "utf8");
  const web = path.join(dir, "CONNECT.md");
  const before = fs.readFileSync(web, "utf8");
  for (const [id, name, prefix] of [
    ["bad/host", "Example", "/everos:"],
    ["x".repeat(65), "Example", "/everos:"],
    ["constructor", "Example", "/everos:"],
    ["example", "", "/everos:"],
    ["example", "Example", "/unregistered "],
  ]) {
    const entry = "hosts[" + JSON.stringify(id) + "] = " + JSON.stringify({ name, prefix }) + ";";
    fs.writeFileSync(file, manifest.replace("export const assistants =", entry + "\nexport const assistants ="));
    const result = run("--build");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid assistant registration/);
    assert.equal(fs.readFileSync(web, "utf8"), before);
  }
});

test("a host using existing capabilities builds from just its adapter and registration", async t => {
  const { dir, run } = checkout(t);
  const file = path.join(dir, "build/plugin-registry.mjs");
  const manifest = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, manifest.replace("export const assistants =",
    'hosts.additional = { ...hosts.cursor, name: "Additional", historyReader: "cursor" };\nexport const assistants ='));
  const adapters = path.join(dir, "adapters/hosts");
  fs.cpSync(path.join(adapters, "cursor"), path.join(adapters, "additional"), { recursive: true });
  const extra = path.join(dir, "additional");
  fs.mkdirSync(extra);
  fs.copyFileSync(path.join(dir, "cursor/package.json"), path.join(extra, "package.json"));
  const guide = path.join(dir, "CONNECT.md");
  const original = fs.readFileSync(guide, "utf8");
  const missing = run("--build");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /additional\/INSTALL\.md/);
  assert.equal(fs.readFileSync(guide, "utf8"), original);
  assert.ok(!fs.existsSync(path.join(extra, "hooks")));
  fs.writeFileSync(path.join(extra, "INSTALL.md"),
    fs.readFileSync(path.join(dir, "cursor/INSTALL.md"), "utf8").replaceAll("Cursor", "Additional"));
  const locations = path.join(adapters, "history/locations.mjs");
  const defaults = fs.readFileSync(locations, "utf8");
  assert.match(run("--build").stderr, /Missing default history directory: additional/);
  assert.ok(!fs.existsSync(path.join(extra, "hooks")));
  const declare = folder => fs.writeFileSync(locations, defaults.replace("cursor: path.join",
    'additional: path.join(home, "' + folder + '"), cursor: path.join'));
  declare(".cursor");
  assert.match(run("--build").stderr, /Shared default history directory/);
  declare(".additional");
  const registered = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, registered.replace('historyReader: "cursor"', 'historyReader: "missing"'));
  assert.match(run("--build").stderr, /Invalid history reader registration: additional/);
  fs.writeFileSync(file, registered);
  const result = run("--build");
  assert.equal(result.status, 0, result.stderr);
  for (const name of ["CONNECT.md", "CONNECT.zh-CN.md"]) {
    const updated = fs.readFileSync(path.join(dir, name), "utf8");
    assert.ok(updated.includes("[Additional](https://github.com/EverMind-AI/everos2-plugins/blob/main/additional/INSTALL.md)"));
  }
  fs.writeFileSync(guide, original);
  assert.notEqual(run("--check").status, 0);
  assert.equal(run("--build").status, 0);
  const decision = path.join(dir, "core/onboarding/handle-invitation.js");
  const policy = fs.readFileSync(decision, "utf8");
  for (const branch of ['if (AGENT_NAME === "additional") throw Error();',
    'if (["additional"].includes(AGENT_NAME)) throw Error();',
    'const agent = AGENT_NAME; if (agent === "additional") throw Error();',
    'if ("additional" !== settings.host) throw Error();', 'switch (settings.host) { case "additional": break; }']) {
    fs.writeFileSync(decision, policy + "\n" + branch);
    assert.match(run("--build").stderr, /Host-specific decision/);
  }
  fs.writeFileSync(decision, policy);
  const installed = path.join(dir, "additional/hooks/scripts/lib");
  const constants = await import(pathToFileURL(path.join(installed, "constants.js")));
  assert.equal(constants.AGENT_NAME, "additional");
  for (const host of [...hosts, "hermes", "additional"]) {
    const html = fs.readFileSync(path.join(dir, host, "join.html"), "utf8");
    assert.match(html, /"additional":"Additional"/);
    const review = fs.readFileSync(path.join(dir, host, "workspace.html"), "utf8");
    assert.match(review, /function sendBrowserHttp/);
    assert.doesNotMatch(review, /inline browser-http/);
  }
  const shared = path.join(dir, "home/.config/everos2/client.json");
  const python = (module, code) => {
    const child = spawnSync("python3", ["-B", "-c", [
      "from pathlib import Path",
      "import runpy, sys",
      "profiles = runpy.run_path(sys.argv[1])",
      "path = Path(sys.argv[2])",
      "profiles['check_assistant']('additional')",
      "import typing",
      "assert 'additional' in typing.get_args(profiles['AssistantId'])",
      code,
    ].join("\n"), path.join(dir, module), shared], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
  };
  python("compat/client_config.py", [
    "for who in ['default', 'second']:",
    "    profiles['write'](path, url='https://test.invalid', key=who+'-test-key', subject=who, profile=who, make_current=who=='default')",
    "assert profiles['use'](path, 'second', assistant='additional')",
  ].join("\n"));
  const { loadConfig } = await import(pathToFileURL(path.join(installed, "config.js")));
  const read = () => loadConfig({ HOME:path.join(dir, "home") }, { readOnly:true });
  assert.equal(read().subject, "second");
  python("hermes/profile_store.py", [
    "assert profiles['load'](path)['assistants']['additional'] == 'second'",
    "assert profiles['load'](path)['default'] == 'default'",
    "assert profiles['use'](path, 'default', assistant='additional')",
  ].join("\n"));
  assert.equal(read().subject, "default");
  const py = path.join(dir, "compat/client_config.py");
  fs.writeFileSync(py,fs.readFileSync(py,"utf8").replace('    "additional",\n',""));
  assert.equal(run("--check").status, 1);
  assert.equal(run("--build").status, 0);
  const { adapters: history } = await import(pathToFileURL(path.join(adapters, "history/transcripts.mjs")));
  assert.equal(history.additional.transcript, history.cursor.transcript);
  assert.equal(history.additional.sourceHost, "additional");
  assert.equal(history.cursor.sourceHost, "cursor");
  assert.equal(history.additional.syncHistory, undefined);
  // A reader is a format, never permission to scan another host's folders.
  const catalog = await import(pathToFileURL(path.join(adapters, "history/catalog.mjs")));
  const reader = await import(pathToFileURL(path.join(adapters, "history/readers.mjs")));
  const sourceRoots = { cursor:path.join(dir,".cursor"), additional:path.join(dir,".additional") };
  for (const [host, root] of Object.entries(sourceRoots)) {
    const folder = path.join(root, "chats/hash", host);
    const log = path.join(root, "projects/demo/agent-transcripts");
    fs.mkdirSync(folder, {recursive:true});
    fs.mkdirSync(log, {recursive:true});
    fs.writeFileSync(path.join(folder, "meta.json"), JSON.stringify({cwd:dir}));
    fs.writeFileSync(path.join(log, host + ".jsonl"), JSON.stringify({role:"user",content:"hello"}));
  }
  assert.deepEqual((await catalog.discover(dir, ["additional"], {sourceRoots:{cursor:sourceRoots.cursor}})).items, []);
  const homeScan = spawnSync(process.execPath, ["--input-type=module", "-e", [
    'import { discover } from "./adapters/hosts/history/catalog.mjs";',
    'const found = await discover(process.cwd(), ["additional"]);',
    'console.log(JSON.stringify(found.items.map(item => item.key)));',
  ].join("\n")], { cwd: dir, env: { ...process.env, HOME: dir, USERPROFILE: dir }, encoding: "utf8" });
  assert.equal(homeScan.status, 0, homeScan.stderr);
  assert.deepEqual(JSON.parse(homeScan.stdout), ["additional:additional"]);
  const { items } = await catalog.discover(dir, ["additional"], {sourceRoots});
  assert.deepEqual(items.map(row => row.key), ["additional:additional"]);
  assert.equal(catalog.stamp(items[0]), items[0].stamp);
  const state = reader.sourceState(items[0], read(), true, sourceRoots);
  assert.ok(state.dirs.some(folder => path.basename(folder) === "additional"));
  assert.ok(!state.dirs.some(folder => path.basename(folder) === "cursor"));
  assert.ok(await reader.readSnapshot(items[0], dir, history.additional.transcript));
  fs.appendFileSync(items[0].metaFile," ");
  await assert.rejects(reader.readSnapshot(items[0], dir, history.additional.transcript), /changed/);
  const entry = await import(pathToFileURL(path.join(installed, "join.js")));
  assert.equal(typeof entry.redeemInvite, "function");
  const { authorizeTool } = await import(pathToFileURL(path.join(installed, "tool-access.js")));
  const { writeState } = await import(pathToFileURL(path.join(installed, "state.js")));
  const config = { dataDir: path.join(dir, "additional-state") };
  assert.ok(writeState(config.dataDir, "new-host", { upload:false }));
  assert.equal(authorizeTool("memory_search", {}, "new-host", config).deny, undefined);
  assert.ok(writeState(config.dataDir, "new-host", { upload:true, targetPaused:true }));
  assert.ok(authorizeTool("memory_search", {}, "new-host", config).deny);
  assert.ok(writeState(config.dataDir, "new-host", { upload:true, destination:"personal" }));
  assert.equal(authorizeTool("memory_search", {}, "new-host", config).personal, true);
  assert.ok(authorizeTool("memory_search", { project_id:"different" }, "new-host", config).deny);
  assert.equal(run("--check").status, 0);
});

test("a port cannot smuggle an implementation into the core by re-exporting it", t => {
  const { dir, run } = checkout(t);
  const file = path.join(dir, "ports/constants.js");
  const original = fs.readFileSync(file, "utf8");
  for (const target of ["../infra/config.js", "#everos/configuration"]) {
    fs.writeFileSync(file, original + '\nexport { loadConfig } from "' + target + '";');
    const result = run("--build");
    assert.equal(result.status, 1, target);
    assert.match(result.stderr, /Port declaration cannot depend on/);
  }
});

test("the build enforces actual imports regardless of formatting and leaves example text alone", t => {
  const { dir, lib, run } = checkout(t);
  const file = path.join(dir, "core/onboarding/onboarding-outcome.js");
  const before = fs.readFileSync(file, "utf8");
  for (const statement of [
    'import{loadConfig as direct}from"../../infra/config.js";',
    'export/* re-export */{verifyConnection}from"#everos/identity";',
    'const { verifyConnection } = await import(/* lazy */ "#everos/identity");',
  ]) {
    fs.writeFileSync(file, before + "\n" + statement);
    const result = run("--build");
    assert.equal(result.status, 1, statement);
    assert.match(result.stderr, /port operation|must use a port/);
  }
  const comment = '// Example only: import { other } from "#everos/identity";';
  fs.writeFileSync(file, before + "\n" + comment + '\nexport{label as example}from"#everos/identity";');
  const result = run("--build");
  assert.equal(result.status, 0, result.stderr);
  const output = fs.readFileSync(lib("codex", "onboarding-outcome.js"), "utf8");
  assert.ok(output.includes(comment));
  assert.ok(output.includes('export{label as example}from"./onboarding-api.js";'));
});

test("a port cannot be widened by an undeclared import, namespace or swapped provider", t => {
  const { dir, run } = checkout(t);
  const file = path.join(dir, "core/history/import/tasks.mjs");
  const before = fs.readFileSync(file, "utf8");
  for (const statement of [
    'import { verifyConnection } from "#everos/identity";',
    'import * as auth from "#everos/identity";',
    'import label from "#everos/identity";',
    'import * as label from "#everos/identity";',
    'import { load } from "#everos/not-declared";',
    'import fs from "node:fs";',
    'const injected = await import(someModule);',
    'const location = import.meta.url;',
    'const send = globalThis.fetch;',
    'const { fetch: send } = globalThis;',
    'const send = fetchImpl;',
    'await fetch("https://example.invalid");',
    'import { sendHttp } from "#everos/http";',
    'import { serveReview } from "#everos/loopback";',
  ]) {
    fs.writeFileSync(file, before + "\n" + statement);
    const result = run("--build");
    assert.notEqual(result.status, 0, statement);
    assert.match(result.stderr, /port operation|must use a port|Unexpected network dependency/);
  }
  fs.writeFileSync(file, before);
  const hostFile = path.join(dir, "adapters/hosts/common/host-input.js");
  const originalHost = fs.readFileSync(hostFile, "utf8");
  for (const statement of [
    'import { verifyConnection } from "#everos/identity";',
    'import { preview } from "../../services/self-hosted/review-api.js";',
    'import { loadConfig } from "../../../infra/config.js";',
    'const raw = await import("#everos/identity");',
    'const raw = await import(`../../services/service.js`);',
    'const raw = await import("../../services/" + "service.js");',
    'const raw = await import(runtimePath);',
    'import { preview } from "#service-alias";',
    'import { request } from "node:https";',
    'await fetchImpl(url);',
  ]) {
    fs.writeFileSync(hostFile, originalHost + "\n" + statement);
    assert.match(run("--build").stderr, /port operation|must use a port/);
  }
  fs.writeFileSync(hostFile, originalHost);
  const manifest = path.join(dir, "package.json");
  const data = JSON.parse(fs.readFileSync(manifest, "utf8"));
  data.imports["#everos/identity"] = data.imports["#everos/interaction"];
  fs.writeFileSync(manifest, JSON.stringify(data));
  assert.match(run("--build").stderr, /Invalid port binding/);
});

test("a new deployment with independent web login needs only an adapter and registration", async t => {
  const { dir, lib, run } = checkout(t);
  const services = path.join(dir, "adapters/services");
  const registry = path.join(services, "registry.js");
  assert.ok(fs.existsSync(registry), "a service registry must select the adapter independently of browser sign-in");
  const manifest = fs.readFileSync(registry, "utf8");
  const at = "const deployments = [";
  assert.ok(manifest.includes(at));
  fs.writeFileSync(path.join(services, "extra-deployment.js"), `
    export function additional({ target }) {
      if (target === "https://scoped.test") return {
        id: "scoped", browserLogin: false, receiptScope: "space", invitationPrefix: "local/invites"
      };
      if (target !== "https://example.test") return null;
      return { id: "additional", web: target + "/account", browserLogin: true,
        invitationPrefix: "extra/invites", receiptScope: "instance", acceptsForm: false };
    }
  `);
  fs.writeFileSync(registry, 'import { additional } from "./extra-deployment.js";\n' +
    manifest.replace(at, at + "additional, "));
  const build = path.join(dir, "build/plugin-registry.mjs");
  fs.writeFileSync(build, fs.readFileSync(build, "utf8")
    .replace('"adapters/services": [', '"adapters/services": ["extra-deployment", '));
  const result = run("--build");
  assert.equal(result.status, 0, result.stderr);
  for (const host of hosts) {
    const { serviceFor } = await import(pathToFileURL(lib(host, "service.js")));
    const service = serviceFor({}, "https://example.test", {});
    assert.equal(service.web, "https://example.test/account");
    const { browserAccess, openHostedReview } = await import(pathToFileURL(lib(host, "website.js")));
    assert.deepEqual(browserAccess({ url:"https://example.test" }, host, {}),
      { kind:"website", url:"https://example.test/account" });
    assert.equal(browserAccess({ url:"https://scoped.test" }, host, {}).kind, "unavailable");
    assert.throws(() => openHostedReview({ target:"https://example.test" }, host, {}), /unavailable/);
    const { selectTarget, targetUnchanged } = await import(pathToFileURL(lib(host, "registry.js")));
    const choice = selectTarget({}, "https://example.test", {});
    assert.equal(targetUnchanged({}, choice, {}), true);
    assert.equal(targetUnchanged({}, choice, {}, "https://scoped.test"), false);
    assert.equal(targetUnchanged({}, choice, { EVEROS_CLOUD_URL:"https://example.test" }), false);
    assert.equal(service.route(false), "extra/invites/redeem");
    const me = { subject: { id: "one" } };
    const expected = { expectedTarget:"example.test", expectedProject:"EverAlgo" };
    const data = { project_id:"p", project_name:"EverAlgo", subject_id:"one", require_approval:true };
    const preview = service.describePreview({ data }, expected, me);
    assert.equal(preview.kind, "ready");
    assert.equal(service.describePreview({ data }, { ...expected, expectedTarget:"elsewhere.test" }, me).kind, "mismatch");
    assert.equal(service.describePreview({ data: { ...data, subject_id:"two" } }, expected, me).kind, "unavailable");
    assert.equal(service.acceptsReceipt(preview.binding), true);
    assert.equal(serviceFor({}, "https://other.test", {}).acceptsReceipt(preview.binding), false);
    const direct = serviceFor({}, "https://other.test", {});
    assert.equal(direct.route(false), "collab/invites/redeem");
    assert.equal(direct.acceptsReceipt({}), true); // historical, before paired existed
    assert.equal(direct.acceptsReceipt({ paired: false }), true);
    assert.equal(direct.acceptsReceipt({ paired: 0 }), false);
    assert.equal(service.acceptsReceipt({ ...preview.binding, paired: false }), false);

    const scoped = serviceFor({}, "https://scoped.test", {});
    assert.equal(scoped.browserLogin, false);
    assert.equal(scoped.route(false), "local/invites/redeem");
    assert.equal(scoped.describePreview({ data }, {}, me).kind, "unavailable");
    const scopedData = { ...data, space_id:"s", space_name:"EverMind" };
    const scopedMe = { ...me, space_id:"s" };
    assert.equal(scoped.describePreview({ data:scopedData }, {}, { ...me, space_id:"other" }).kind, "unavailable");
    assert.equal(scoped.describePreview({ data:scopedData }, { expectedTarget:"EverMind" }, scopedMe).kind, "ready");
    assert.equal(scoped.describePreview({ data:scopedData }, { expectedTarget:"other" }, scopedMe).kind, "mismatch");
    assert.equal(scoped.acceptsReceipt(preview.binding), false);
    assert.throws(() => serviceFor({}, "https://example.test", { EVEROS_CLOUD_URL:"https://example.test" }), /Ambiguous/);
  }
});

test("a single policy change updates every installed JavaScript tool decision", async t => {
  const { dir, lib, run } = checkout(t);
  const file = path.join(dir, "core/tools/tool-access.js");
  const source = fs.readFileSync(file, "utf8");
  assert.match(source, /function toolDecision\(/);
  const query = { state: { upload:true, destination:"personal" }, tool:"architecture_read" };
  const before = await import(pathToFileURL(lib("codex", "tool-access.js")));
  assert.ok(before.toolDecision(query).deny);
  fs.writeFileSync(file, source.replace("const PERSONAL_TOOLS = new Set([", 'const PERSONAL_TOOLS = new Set(["architecture_read", '));
  const result = run("--build");
  assert.equal(result.status, 0, result.stderr);
  for (const host of hosts) {
    const module = await import(pathToFileURL(lib(host, "tool-access.js")) + "?updated");
    assert.equal(module.toolDecision(query).deny, undefined, host);
    assert.equal(module.toolDecision({ ...query, state: { upload:false } }).deny, undefined, host);
    assert.ok(module.toolDecision({ ...query, state: { upload:false, targetPaused:true } }).deny, host);
    const config = { dataDir: path.join(dir, "isolated-state", host) };
    const { writeState } = await import(pathToFileURL(lib(host, "state.js")));
    assert.ok(writeState(config.dataDir, "change", query.state));
    assert.equal(module.authorizeTool(query.tool, {}, "change", config).personal, true, host);
    assert.ok(module.authorizeTool(query.tool, { project_id:"different" }, "change", config).deny, host);
  }
});

test("an installed launcher with the wrong executable mode is rejected and repaired",
    { skip: process.platform === "win32" }, t => {
  const { dir, run } = checkout(t);
  const launcher = path.join(dir, "codex/hooks/node.sh");
  fs.chmodSync(launcher, 0o644);
  assert.notEqual(run("--check").status, 0);
  assert.equal(run("--build").status, 0);
  assert.ok(fs.statSync(launcher).mode & 0o100);
  assert.equal(run("--check").status, 0);
});

test("the shared profile store and independent Hermes package cannot drift on configuration or receipts", t => {
  const { dir, run } = checkout(t);
  const source = path.join(dir, "compat/client_config.py");
  const installed = path.join(dir, "hermes/profile_store.py");
  fs.appendFileSync(source, "# fixture change to the common writer\n");
  assert.notEqual(run("--check").status, 0);
  assert.equal(run("--build").status, 0);
  assert.deepEqual(fs.readFileSync(installed), fs.readFileSync(source));
  assert.equal(run("--check").status, 0);
});
