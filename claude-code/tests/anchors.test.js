import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRemote, resolveAnchors } from "../hooks/scripts/lib/anchors.js";

test("every clone URL of one repository is one git_remote anchor", () => {
  const want = "gitlab.com/example/team/platform/demo";
  for (const url of [
    "git@gitlab.com:example/team/platform/demo.git",
    "https://gitlab.com/example/team/platform/demo.git",
    "https://gitlab.com/example/team/platform/demo",
    "ssh://git@gitlab.com:22/example/team/platform/demo.git",
    "ssh://git@GitLab.com/example/team/platform/demo/",
  ]) assert.equal(normalizeRemote(url), want, url);
});

test("credentials in a remote never reach an anchor", () => {
  assert.equal(normalizeRemote("https://alice:ghp_secret@github.com/acme/api.git"), "github.com/acme/api");
  assert.equal(normalizeRemote("https://oauth2:tok@gitlab.com/acme/api"), "gitlab.com/acme/api");
});

test("the path keeps its case; the host is folded", () => {
  assert.equal(normalizeRemote("git@GitHub.com:EverMind-AI/EverOS.git"), "github.com/EverMind-AI/EverOS");
});

test("a local remote is its path; nothing is nothing", () => {
  assert.equal(normalizeRemote("/srv/git/repo.git"), "/srv/git/repo");
  assert.equal(normalizeRemote("file:///srv/git/repo.git"), "/srv/git/repo");
  assert.equal(normalizeRemote(""), null);
  assert.equal(normalizeRemote(null), null);
});

test("anchors: the remote first, then the checkout's top level", () => {
  const git = (args) => (args[0] === "config" ? "git@github.com:acme/api.git" : "/work/api");
  assert.deepEqual(resolveAnchors("/work/api/src", git), ["git_remote=github.com/acme/api", "path=/work/api"]);
});

test("no remote: the top level alone; no git: the directory itself", () => {
  assert.deepEqual(resolveAnchors("/work/api/src", (args) => (args[0] === "config" ? null : "/work/api")), ["path=/work/api"]);
  assert.deepEqual(resolveAnchors("/tmp/scratch", () => null), ["path=/tmp/scratch"]);
});
