import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProjectHistory } from "../codex/skills/import-history/scripts/history.mjs";

test("installed project history verifies scope before and after consent", async t => {
  const home = mkdtempSync(join(tmpdir(), "project-scope-"));
  const previous = process.env;
  t.after(() => {
    process.env = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const space = "11111111-1111-4111-8111-111111111111";
  const identity = { space, role: "member", subject: "you" };
  const requests = [];
  const server = createServer((req, res) => {
    const route = req.url.split("?")[0];
    requests.push(req.method + " " + route);
    const project = {
      id: "verify", name: "Control", access: identity.role, archived_at: null,
      anchors: [{ kind: "git_remote", value: "example.test/qa/control" }],
    };
    res.setHeader("Content-Type", "application/json");
    if (identity.space) res.setHeader("X-EverOS-Space-Id", identity.space);
    const data = route === "/api/v3/me"
      ? { subject: { id: identity.subject }, projects: [project], management: false }
      : route === "/api/v3/projects/verify" ? project : null;
    if (!data) res.statusCode = 404;
    res.end(JSON.stringify({ data }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });

  const url = "http://127.0.0.1:" + server.address().port;
  const file = join(home, "client.json");
  process.env = {
    PATH: previous.PATH, HOME: home, CODEX_HOME: join(home, ".codex"), XDG_CONFIG_HOME: home,
    EVEROS_AUTH__CLIENT_CONFIG: file, EVEROS_CLOUD_URL: url, EVEROS_NO_BROWSER: "1",
  };
  function profile(space_id) {
    writeFileSync(file, JSON.stringify({
      default: "default", assistants: { codex: "default" },
      profiles: { default: { url, key: "local-test-only", subject: "you", space_id } },
    }));
  }
  profile(space);
  const offer = space_id => ({
    action: "offer", days: 5, project_id: "verify", ...(space_id !== undefined && { space_id }),
  });
  const ctx = { sessionId: "synthetic-only" };
  let decisions = 0;
  const { tool, run } = createProjectHistory({ host: "codex", ask: async () => { decisions++; return 1; } });
  const pattern = new RegExp(tool.inputSchema.properties.space_id.pattern);
  assert.match(space, pattern);
  assert.doesNotMatch("wrong/space", pattern);
  assert.doesNotMatch("a".repeat(129), pattern);
  assert(!tool.inputSchema.required.includes("space_id"));

  for (const [name, target, actual, who, role] of [
    ["wrong requested space", "another", space, "you", "admin"],
    ["omitted target", undefined, space, "you", "admin"],
    ["missing header", space, "", "you", "admin"],
    ["wrong returned space", space, "other", "you", "admin"],
    ["different account", space, space, "somebody", "member"],
    ["viewer", space, space, "you", "viewer"],
  ]) {
    Object.assign(identity, { space: actual, role, subject: who });
    requests.length = 0;
    assert.equal((await run(offer(target), ctx)).ok, false, name);
    assert.equal(decisions, 0, name);
    assert(requests.every(r => r === "GET /api/v3/me"), name);
  }
  identity.role = "member";
  assert.equal((await run(offer(space), ctx)).state, "skipped");
  assert.equal(decisions, 1);
  assert(requests.every(r => r.startsWith("GET ") && !r.includes("imports")));

  for (const change of [{ space: "changed" }, { subject: "changed" }, { role: "viewer" }]) {
    Object.assign(identity, { space, role: "member", subject: "you" });
    requests.length = 0;
    let prompts = 0;
    const handler = createProjectHistory({
      host: "codex", ask: async () => { prompts++; Object.assign(identity, change); return 0; },
    });
    assert.equal((await handler.run(offer(space), ctx)).ok, false);
    assert.equal(prompts, 1);
    assert.equal(requests.filter(r => r === "GET /api/v3/me").length, 2);
    assert.equal((await handler.run({ action: "preview", project_id: "verify", workspace: home }, ctx)).ok, false);
    assert(requests.every(r => r.startsWith("GET ") && !r.includes("imports")));
  }

  Object.assign(identity, { space, role: "member", subject: "you" });
  const success = createProjectHistory({ host: "codex", ask: async () => 0 });
  const verified = await success.run(offer(space), ctx);
  assert(verified.ok && verified.data.space_verified && verified.data.write_verified);
  assert.equal(verified.data.days, 5);
  assert.equal(verified.data.project_id, "verify");

  // A self-hosted service without a space still offers a private choice.
  identity.space = "";
  profile(undefined);
  assert.equal((await run(offer(undefined), ctx)).state, "skipped");
  assert.equal(decisions, 2);
});
