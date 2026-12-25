import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";
import { updateState } from "../hooks/scripts/lib/state.js";

const SCRIPT = "hooks/scripts/artifact.js";
const LINK = "https://claude.ai/code/artifact/5d0e9c1a-2b3c-4d5e-8f90-a1b2c3d4e5f6";
const REMOTE = "git@gitlab.com:example/team/platform/demo.git";
const ANCHOR = "git_remote=gitlab.com/example/team/platform/demo";
const PAGE = "<html><head><title>Retry plan</title></head><body><p>Retries: five.</p></body></html>";

function repo() {
  const dir = tempDir("everos2-repo-");
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", REMOTE]);
  return fs.realpathSync(dir);
}

function published(cwd, { file = "plan.html", text = PAGE, toolInput = {}, response } = {}) {
  fs.writeFileSync(path.join(cwd, file), text);
  return {
    session_id: "s1",
    cwd,
    hook_event_name: "PostToolUse",
    tool_name: "Artifact",
    tool_input: { file_path: file, ...toolInput },
    tool_response: response ?? `Published ${LINK}. This session now watches it.`,
  };
}

test("a published page is kept as a document of the session's project, by its link", async () => {
  const engine = await startFakeEngine({ anchors: { [ANCHOR]: "P" } });
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = repo();
  try {
    const { code, stdout } = await runHookScript(SCRIPT, published(cwd), box.env);
    assert.equal(code, 0);
    assert.equal(stdout, "");
    const [up] = engine.only("POST", "/api/v3/knowledge/documents");
    assert.equal(up.authorization, `Bearer ${KEY}`);
    assert.deepEqual(up.body.fields, {
      title: "Retry plan",
      source_type: "claude_artifact",
      external_id: LINK,
      source_url: LINK,
      project_id: "P",
    });
    assert.deepEqual([up.body.file.name, up.body.file.type, up.body.file.text], ["plan.html", "text/html", PAGE]);
    // published again: the same document
    await runHookScript(SCRIPT, published(cwd, { text: PAGE.replace("five", "seven") }), box.env);
    assert.equal(engine.documents.size, 1);
    const [doc] = engine.documents.values();
    assert.equal(doc.replacing, true);
  } finally { await engine.close(); }
});

test("an update names its link in the input; a Markdown page is titled by its heading", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = tempDir("everos2-cwd-");
  try {
    const call = published(cwd, { file: "notes.md", text: "# Launch notes\n\nShip Friday.", toolInput: { url: LINK }, response: { ok: true } });
    await runHookScript(SCRIPT, call, box.env);
    const [up] = engine.only("POST", "/api/v3/knowledge/documents");
    assert.equal(up.body.fields.title, "Launch notes");
    assert.equal(up.body.fields.external_id, LINK);
    assert.equal("project_id" in up.body.fields, false); // in no project: the caller's own
    assert.equal(up.body.file.type, "text/markdown");
  } finally { await engine.close(); }
});

test("a version still being read is waited for, then replaced", async () => {
  const engine = await startFakeEngine();
  engine.setBusyDocuments(1);
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = tempDir("everos2-cwd-");
  try {
    const { code } = await runHookScript(SCRIPT, published(cwd), box.env);
    assert.equal(code, 0);
    assert.equal(engine.only("POST", "/api/v3/knowledge/documents").length, 2);
    assert.equal(engine.documents.size, 1);
  } finally { await engine.close(); }
});

test("what is not a published page is passed over", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = tempDir("everos2-cwd-");
  try {
    const calls = [
      { ...published(cwd), tool_name: "Write" },
      published(cwd, { toolInput: { action: "read", url: LINK } }),
      published(cwd, { toolInput: { asset: true, url: LINK } }),
      published(cwd, { file: "logo.png", text: "png" }),
      published(cwd, { response: "Published, no link here" }),
    ];
    for (const call of calls) {
      const { code, stdout } = await runHookScript(SCRIPT, call, box.env);
      assert.equal(code, 0);
      assert.equal(stdout, "");
    }
    assert.equal(engine.only("POST", "/api/v3/knowledge/documents").length, 0);
  } finally { await engine.close(); }
});

test("with no engine connected nothing is sent and the host sees nothing", async () => {
  const box = sandbox({ client: null });
  const cwd = tempDir("everos2-cwd-");
  const { code, stdout } = await runHookScript(SCRIPT, published(cwd), box.env);
  assert.equal(code, 0);
  assert.equal(stdout, "");
});

test("personal artifact handling exits before opening or probing a project and before uploading", async () => {
  const engine = await startFakeEngine({ anchors: { [ANCHOR]: "P" } });
  const box = sandbox({ url: engine.url, key: KEY });
  const cwd = repo();
  try {
    updateState(box.dataDir, "s1", { destination: "personal", project: { id: "P", name: "Project" }, upload: true });
    const result = await runHookScript(SCRIPT, published(cwd), box.env);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, "");
    assert.deepEqual(engine.requests, []);
    // The same publish from a separate project session still works.
    await runHookScript(SCRIPT, { ...published(cwd), session_id: "project-sibling" }, box.env);
    assert.equal(engine.documents.size, 1);
  } finally { await engine.close(); }
});

test("personal and unverified artifacts stop before disk access; authorized reads still surface missing files", async t => {
  const scope = { outside_projects: false, project_modes: {} };
  const engine = await startFakeEngine({ assistantScope: scope });
  t.after(() => engine.close());
  const box = sandbox({ url: engine.url, key: KEY });
  updateState(box.dataDir, "s1", { destination: "personal" });
  const input = { session_id: "s1", tool_name: "Artifact", tool_input: { file_path: "/missing-everos-artifact.html" }, tool_response: `Published ${LINK}` };
  const personal = await runHookScript(SCRIPT, input, box.env);
  assert.equal(personal.code, 0);
  assert.equal(personal.stdout, "");
  assert.equal(personal.stderr, "");
  const denied = await runHookScript(SCRIPT, { ...input, session_id: "denied" }, box.env);
  assert.equal(denied.stderr, "");
  scope.outside_projects = true;
  const project = await runHookScript(SCRIPT, { ...input, session_id: "project-sibling" }, box.env);
  assert.match(project.stderr, /ENOENT/);
});
