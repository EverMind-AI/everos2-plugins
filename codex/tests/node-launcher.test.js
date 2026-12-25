// hooks/node.sh: the hook command runs it, and it finds node for the script.
// The host's PATH is played by a directory that holds a stub node (or nothing),
// so which node ran, with what, is read off the stub's output.
// The same file runs in both plugins.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { root, tempDir } from "./helpers/run-hook.js";

const launcher = path.join(root, "hooks", "node.sh");
const shells = ["/bin/sh", "/bin/dash"].filter((s) => fs.existsSync(s));

/** A node that says which file it is, what it ran, and what it was handed. */
function stubNode(file, version = "v22.1.0") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    "#!/bin/sh",
    `if [ "$1" = --version ]; then echo ${version}; exit 0; fi`,
    'read -r input',
    'printf "%s|%s|%s|%s" "$0" "$1" "${EVEROS_PLUGIN_NODE_OFF_PATH:-}" "$input"',
    "exit 7",
  ].join("\n"), { mode: 0o755 });
  return file;
}

function run(shell, script, { pathDirs = [], env = {} } = {}) {
  const home = env.HOME ?? tempDir();
  const out = spawnSync(shell, [launcher, script], {
    input: "the hook input\n",
    encoding: "utf8",
    env: { PATH: pathDirs.length ? pathDirs.join(":") : tempDir(), HOME: home, ...env },
  });
  const [ran, arg, offPath, input] = out.stdout.split("|");
  return { code: out.status, stdout: out.stdout, stderr: out.stderr, ran, arg, offPath, input };
}

const systemNodes = ["/opt/homebrew/bin/node", "/usr/local/bin/node"].filter((f) => fs.existsSync(f));

for (const shell of shells) {
  test(`${shell}: a node on PATH runs the script as it is, unchecked, with stdin and exit status passed through`, () => {
    const bin = tempDir();
    // a version below 20 too: a host that found node before runs the same one
    stubNode(path.join(bin, "node"), "v18.0.0");
    const r = run(shell, "recall.js", { pathDirs: [bin] });
    assert.equal(r.ran, path.join(bin, "node"));
    assert.equal(r.arg, path.join(root, "hooks", "scripts", "recall.js"));
    assert.equal(r.offPath, "", "on PATH: no notice");
    assert.equal(r.input, "the hook input");
    assert.equal(r.code, 7);
  });

  test(`${shell}: off PATH, fnm's default node is found and named to the script`, () => {
    const home = tempDir();
    const node = stubNode(path.join(home, ".local/share/fnm/aliases/default/bin/node"));
    const r = run(shell, "capture.js", { env: { HOME: home } });
    assert.equal(r.ran, node);
    assert.equal(r.arg, path.join(root, "hooks", "scripts", "capture.js"));
    assert.equal(r.offPath, node);
    assert.equal(r.input, "the hook input");
  });

  test(`${shell}: off PATH, the newest nvm node of 20 or later is kept, an older one never`, (t) => {
    if (systemNodes.length) return t.skip(`a node at ${systemNodes[0]} would be found as well`);
    const home = tempDir();
    const versions = path.join(home, ".nvm/versions/node");
    stubNode(path.join(versions, "v18.20.0/bin/node"), "v18.20.0");
    stubNode(path.join(versions, "v20.11.0/bin/node"), "v20.11.0");
    const newest = stubNode(path.join(versions, "v22.3.0/bin/node"), "v22.3.0");
    assert.equal(run(shell, "recall.js", { env: { HOME: home } }).ran, newest);

    fs.rmSync(path.join(versions, "v20.11.0"), { recursive: true });
    fs.rmSync(path.join(versions, "v22.3.0"), { recursive: true });
    const old = run(shell, "recall.js", { env: { HOME: home } });
    assert.equal(old.stdout, "", "node 18 is not run");
    assert.equal(old.code, 0);
  });

  test(`${shell}: no node anywhere: exit 0; the session start says memory is off, other hooks say nothing`, (t) => {
    if (systemNodes.length) return t.skip(`a node at ${systemNodes[0]} would be found`);
    const start = run(shell, "session-start.js");
    assert.equal(start.code, 0);
    assert.match(JSON.parse(start.stdout).systemMessage, /no Node\.js 20 or later.*Memory is off/);
    for (const script of ["recall.js", "capture.js", "flush.js", "tool-guard.js"]) {
      const r = run(shell, script);
      assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""], script);
    }
  });

  test(`${shell}: on Windows (Git Bash) the Windows places are looked at, not the Unix ones`, () => {
    const home = tempDir();
    stubNode(path.join(home, ".local/share/fnm/aliases/default/bin/node"));
    const programFiles = tempDir();
    const node = stubNode(path.join(programFiles, "nodejs", "node.exe"));
    const r = run(shell, "recall.js", { env: { HOME: home, OS: "Windows_NT", PROGRAMFILES: programFiles } });
    assert.equal(r.ran, node);
    assert.equal(r.offPath, node);
  });
}

test("the MCP bridge in .mcp.json is started by a node found off PATH", () => {
  const home = tempDir();
  const node = stubNode(path.join(home, ".local/share/fnm/aliases/default/bin/node"));
  const r = run("/bin/sh", "../../mcp.js", { env: { HOME: home } });
  assert.equal(r.ran, node);
  assert.equal(path.resolve(r.arg), path.join(root, "mcp.js"));
  assert.ok(fs.existsSync(path.resolve(r.arg)));
});
