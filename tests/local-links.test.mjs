import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { loadConfig } from "../codex/hooks/scripts/lib/config.js";
import { createClient } from "../codex/hooks/scripts/lib/everos.js";
import { runWorkspaceTool } from "../codex/hooks/scripts/lib/workspace.js";
import { invitationSetup } from "../codex/hooks/scripts/lib/invitation-setup.js";
import { workspaceLocation, sessionLocation } from "../codex/hooks/scripts/lib/session.js";

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "local-bank-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, "bank");
  const dir = (name) => path.join(root, name);
  const git = (name, ...args) => execFileSync("git", ["-C", dir(name), ...args]);
  for (const name of ["web", "server", "mobile", "docs/sub", "docs/test", "node_modules/hidden"]) {
    fs.mkdirSync(dir(name), { recursive: true });
    if (name === "docs/sub") continue;
    git(name, "init", "-q");
    if (name !== "docs/test") git(name, "remote", "add", "origin", "git@github.com:org/" + name + ".git");
  }
  fs.symlinkSync(dir("server"), dir("alias"));
  const env = {
    HOME: home,
    EVEROS_URL: "http://127.0.0.1:8901",
    EVEROS_KEY: "test-account",
    EVEROS_NO_BROWSER: "1",
  };
  const config = loadConfig(env);
  const project = {
    id: "P",
    name: "Example Bank",
    access: "member",
    anchors: [{ kind: "git_remote", value: "github.com/org/web" }],
    repository_hints: [createHash("sha256").update("git_remote=github.com/org/server").digest("hex")],
  };
  const me = { subject: { id: "member" }, space_id: "lab", projects: [project] };
  const calls = [],
    check = { pause: false };
  config.fetchImpl = async (url, init) => {
    const route = new URL(url).pathname.split("/api/v3")[1];
    calls.push([route, init.method, init.body]);
    const data =
      route === "/me"
        ? me
        : route === "/me/recording-check"
          ? check
          : me.projects.find((p) => route === "/projects/" + p.id);
    return Response.json({ data }, { headers: { "x-everos-space-id": me.space_id } });
  };
  const run = async (action, name, selection, confirm, ask) => {
    const args = {
      action,
      project_id: "P",
      ...(selection && { selection: JSON.stringify(selection) }),
      ...(confirm && { confirm }),
    };
    const result = await runWorkspaceTool("everos_project_init", args, {
      env,
      config,
      cwd: dir(name),
      sessionId: "setup",
      ask,
    });
    return { ok: result.ok, ...JSON.parse(result.text) };
  };
  const apply = async (action, name, selection, ask = async () => 0) => {
    const preview = await run(action, name, selection);
    assert.ok(preview.confirm, JSON.stringify(preview));
    return run(action, name, selection, preview.confirm, ask);
  };
  const where = async (name) =>
    (await workspaceLocation(createClient(config), { cwd: dir(name), dataDir: config.dataDir, me })).project;
  return { dir, git, config, me, project, run, apply, where, check, calls };
}

test("team Git routes automatically, source hints need private consent, unlink keeps cloud intact", async (t) => {
  const { dir, config, me, apply, where, calls } = fixture(t);
  assert.equal((await where("web")).id, "P");
  const status = () =>
    invitationSetup(config, me, { outside_projects: true, project_modes: {} }, "P", "here", dir("server"));
  assert.equal((await status()).folder, "candidate");
  assert.equal(await where("server"), null);
  assert.equal((await apply("link_local", "server", undefined, async () => 1)).status, "cancelled");
  assert.equal(await where("server"), null);
  const linked = await apply("link_local", "server");
  assert.equal(linked.status, "linked");
  assert.equal(linked.locations[0].status, "local_link");
  assert.equal((await where("server")).id, "P");
  assert.equal((await status()).folder, "local_link");
  me.space_id = "other";
  assert.equal(await where("server"), null);
  me.space_id = "lab";
  me.subject.id = "someone";
  assert.equal(await where("server"), null);
  me.subject.id = "member";
  const unlinked = await apply("unlink_local", "server");
  assert.equal(unlinked.status, "unlinked");
  assert.equal(unlinked.locations[0].status, "candidate");
  assert.equal(await where("server"), null);
  assert.ok(
    calls.every(
      ([route, method, body]) =>
        method === "GET" ||
        (route === "/me/recording-check" && !body.includes("server") && !body.includes(dir(""))),
    ),
  );
});

test("bounded discovery, selected roots only, plain descendants stop at a nested Git", async (t) => {
  const { run, apply, where } = fixture(t);
  assert.equal((await run("discover_local", "")).repositories, undefined);
  const list = await apply("discover_local", "");
  assert.deepEqual(list.repositories.map((r) => r.path).sort(), ["docs/test", "mobile", "server", "web"]);
  assert.equal(list.repositories.find((r) => r.path === "server").status, "candidate");
  for (const invalid of [["../"], ["alias"], ["server", "bad"]])
    assert.equal((await run("link_local", "", invalid)).ok, false);
  const selection = ["web", "mobile", "docs"];
  const preview = await run("link_local", "", selection);
  assert.deepEqual(preview.plan.locations.map(l => l.status), ["linked", "unlinked", "unlinked"]);
  const linked = await apply("link_local", "", selection);
  assert.equal(linked.status, "linked");
  assert.deepEqual(linked.locations.map(l => l.status), ["linked", "local_link", "local_link"]);
  assert.equal((await where("mobile")).id, "P");
  assert.equal((await where("docs/sub")).id, "P");
  assert.equal(await where("docs/test"), null);
  assert.equal(await where("server"), null);
  assert.equal(await where(""), null);
});

test("drift, competing anchors and revocation pause new sessions without moving existing ones", async (t) => {
  const { dir, config, me, project, git, run, apply, where, check } = fixture(t);
  await apply("link_local", "mobile");
  check.pause = true;
  assert.equal(await where("mobile"), undefined);
  check.pause = false;
  me.projects = [];
  assert.equal(await where("mobile"), undefined);
  me.projects = [
    project,
    {
      id: "Q",
      name: "Other",
      access: "viewer",
      anchors: [
        { kind: "git_remote", value: "github.com/org/mobile" },
        { kind: "path", value: dir("web") },
      ],
    },
  ];
  assert.equal(await where("mobile"), undefined);
  assert.equal(await where("web"), undefined);
  assert.equal((await run("link_local", "", ["server", "mobile"])).ok, false);
  assert.equal(await where("server"), null);
  const pinned = await sessionLocation(
    { getSession: async () => ({ project_id: "Q" }) },
    { hostSessionId: "old", dataDir: config.dataDir, cwd: dir("mobile"), me },
  );
  assert.equal(pinned.project.id, "Q");
  me.projects = [project];
  git("mobile", "remote", "set-url", "origin", "git@github.com:changed/fork.git");
  assert.equal(await where("mobile"), undefined);
  assert.equal(
    (
      await apply("link_local", "server", undefined, async () => {
        check.pause = true;
        return 0;
      })
    ).ok,
    false,
  );
  assert.equal(await where("server"), null);
});

test("an exact plain link survives key rotation but not a server or directory change", async (t) => {
  const { config, me, dir, where } = fixture(t);
  const opts = { config, cwd: dir("docs"), sessionId: "setup", ask: async () => 0 };
  const args = { action: "link_local", project_id: "P", descendants: "exact" };
  const preview = await runWorkspaceTool("everos_project_init", args, opts);
  assert.ok(preview.ok, preview.text);
  const confirm = JSON.parse(preview.text).confirm;
  const done = await runWorkspaceTool("everos_project_init", { ...args, confirm }, opts);
  assert.equal(JSON.parse(done.text).status, "linked");
  assert.equal(await where("docs/sub"), null);
  const location = async (overrides) => (await workspaceLocation(createClient({ ...config, ...overrides, isCurrent: () => true }),
    { cwd: dir("docs"), me })).project;
  assert.equal((await location({ key: "new-test-key" })).id, "P");
  assert.equal(await location({ url: "https://example.invalid" }), null);
  fs.renameSync(dir("docs"), dir("old-docs"));
  fs.mkdirSync(dir("docs"));
  assert.equal(await where("docs"), undefined);
});

test("macOS system path aliases agree for daily routing and a competing project still blocks it", async t => {
  const { dir, project, me, where } = fixture(t);
  const canonical = dir("docs");
  const shortcut = canonical.replace(/^\/private\/(var|tmp)\//, "/$1/");
  project.anchors = [{ kind: "path", value: shortcut }];
  assert.equal((await where("docs"))?.id, "P");
  me.projects.push({ id: "Q", access: "member", anchors: [{ kind: "path", value: canonical }] });
  assert.equal(await where("docs"), undefined);
});

test("Codex requests a link choice without writing, then consumes one verified reply", async t => {
  const { createChatReview } = await import("../codex/hooks/scripts/lib/chat-review.js");
  const { rememberPrompt } = await import("../codex/hooks/scripts/lib/state.js");
  const { dir, config, where } = fixture(t);
  const review = createChatReview();
  const base = { project_id: "P", cwd: dir("docs") };
  const call = (args, turn, input) => {
    if (input) rememberPrompt(config.dataDir, "setup", turn, input);
    return review({ name: "everos_project_init", config, args, session: "setup", turn, cwd: base.cwd },
      (ask, normalized = args) => runWorkspaceTool("everos_project_init", normalized, {
        config, cwd: base.cwd, sessionId: "setup", ask,
      }));
  };
  const plan = JSON.parse((await call({ ...base, action: "link_local" }, "plan")).text);
  assert.ok(plan.preview);
  assert.equal(plan.confirm, undefined);
  assert.equal(plan.plan.locations[0].status, "unlinked");
  const request = { ...base, action: "request_link_local", preview: plan.preview };
  const apply = { ...base, action: "link_local", confirm: plan.preview };
  assert.equal((await call(apply, "no-request")).ok, false);
  assert.equal((await call({ ...request, confirm: plan.preview }, "combined")).ok, false);
  const begin = async turn => {
    const response = await call(request, turn);
    assert.equal(response.ok, true, response.text);
    const prompt = JSON.parse(response.text);
    assert.equal(prompt.status, "awaiting_user_reply");
    assert.match(prompt.next, /link_local/);
    return prompt.reply.zh;
  };
  const first = await begin("start");
  assert.equal(await begin("repeat"), first);
  await call(request, "still-request", first);
  assert.equal(await where("docs"), null);
  assert.equal(JSON.parse((await call(apply, "deny", "取消")).text).status, "cancelled");
  assert.equal(await where("docs"), null);
  await begin("invalid");
  assert.equal((await call(apply, "guess", "同意")).ok, false);
  assert.equal(await where("docs"), null);
  const stale = await begin("stale");
  assert.equal((await call({ ...apply, cwd: dir("mobile") }, "moved", stale)).ok, false);
  assert.equal(await where("mobile"), null);
  const choice = await begin("last");
  assert.equal(await where("docs"), null);
  const result = await call(apply, "reply", choice);
  assert.equal(result.ok, true, result.text);
  assert.equal(JSON.parse(result.text).locations[0].status, "local_link");
  assert.equal((await where("docs")).id, "P");
  assert.equal((await call(apply, "replay", choice)).ok, false);
});
