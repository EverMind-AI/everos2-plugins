import { confirmReview, confirmInChat, sendProjectChoice } from "../../tests/confirm-review.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { startFakeEngine, KEY } from "./helpers/fake-engine.js";
import { root, runHookScript, sandbox, tempDir } from "./helpers/run-hook.js";

const isCodex = fs.existsSync(path.join(root, ".codex-plugin", "plugin.json"));
const hookScript = "hooks/scripts/recall.js";

function encodeInvite(url, secret = "0123456789abcdef0123456789abcdef", k = undefined) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes = Buffer.from(JSON.stringify({ u: url, s: secret, k }), "utf8");
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return `evr-inv-${out.toLowerCase()}`;
}

function assertNoCredentials(output) {
  assert.ok(!/evr-inv-[a-z2-7]+|evk_|evr-key-|0123456789abcdef0123456789abcdef/i.test(output),
    "plugin output must not expose an invitation, decoded secret or credential");
}

function callJoinMcp(args, env, { cwd = root, meta = undefined, choice } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "mcp.js")], {
      cwd,
      env: { PATH: process.env.PATH, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        assertNoCredentials(out + err);
        assert.equal(code, 0, err);
        const lines = out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
        resolve({
          answer: lines.find((m) => m.id === 1),
          messages: lines,
        });
      } catch (e) {
        reject(e);
      }
    });
    const params = {
      name: "everos_join",
      arguments: args,
      ...(meta ? { _meta: meta } : {}),
    };
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params };
    if (choice) sendProjectChoice(child, request, choice);
    else child.stdin.end(JSON.stringify(request) + "\n");
  });
}

test("everos_join MCP tool waits for a browser review of a flattened invitation before writing client.json (0600)", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ client: null });
  const invite = encodeInvite(engine.url);
  try {
    // Also verifies flattened single-line paste (`...evr-inv-<base32>Or open...`) does not swallow `Or`.
    const { answer, messages } = await callJoinMcp(
      {
        code: `Join our team:${invite}Or open the workspace`,
        name: "Alice Wu",
        email: "alice@example.com",
      },
      box.env,
    );
    assert.equal(answer.result.isError, false);
    assert.equal(engine.only("POST", "/api/v3/collab/invites/redeem").length, 0);
    assert.equal(fs.existsSync(box.env.EVEROS_AUTH__CLIENT_CONFIG), false);
    await confirmReview(answer.result.content[0].text);
    assert.doesNotMatch(answer.result.content[0].text, new RegExp(KEY));
    assert.ok(!messages.some((m) => m.method === "notifications/tools/list_changed"));

    const calls = engine.only("POST", "/api/v3/collab/invites/redeem");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.code, invite);
    assert.equal(calls[0].body.display_name, "Alice Wu");
    assert.equal(calls[0].body.email, undefined);
    assert.equal(calls[0].authorization, undefined);

    const cfgPath = box.env.EVEROS_AUTH__CLIENT_CONFIG;
    const saved = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(saved.url, engine.url);
    assert.equal(saved.key, KEY);
    assert.equal(saved.subject, "alice");
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
  } finally {
    await engine.close();
  }
});

function assertInvitationPassed(res) {
  assert.equal(res.code, 0);
  assertNoCredentials(res.stdout + res.stderr);
  assert.equal(res.json, null, "let the host see the request, but do not post or store it");
}

test("both invitation kinds are visible to the assistant without any implicit application", async (t) => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({ url:engine.url, key:KEY });
  const link = engine.url + "/#invite=" + encodeInvite(engine.url);
  const cloud = "https://example.org/join/abcdefghijklmnopqrstu23456";
  const card = "邀请你加入 EverOS 团队记忆（工作区：" + new URL(engine.url).host + " · 项目：Review project）。\n" +
    "直接把这段消息发给你的编程 Agent 即可自动接入。\n" + link;
  for (const prompt of [link, cloud, card, card + "\n" + card, "Join this project:\n" + link,
    "只解释，不要加入 " + link, "Quoted by a colleague: " + link, "Which one? " + link + " " + cloud,
    "everos join " + link, "/everos:join " + link, "$everos:join " + link,
    '<pasted_content id="a1">\n' + card + '\n</pasted_content id="a1">']) {
    assertInvitationPassed(await runHookScript(hookScript, { session_id:"s-no-apply", prompt }, box.env));
  }
  assert.equal(engine.requests.length, 0, "includes no automatic search or preview");
});

test("a device code, permanent key or unreadable grant stays private, even next to a project invite", async t => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({client:null});
  const invite = encodeInvite(engine.url);
  const device = encodeInvite(engine.url, "private-device-secret", "device");
  for (const prompt of [invite + " " + device, invite + " evk_not_for_model", "evr-inv-aaaaaa", "is this safe? " + device]) {
    const out = await runHookScript(hookScript, {session_id:"s-private", prompt}, box.env);
    assert.equal(out.code, 0);
    assertNoCredentials(out.stdout + out.stderr);
    assert.equal(out.json?.continue, false);
    assert.equal(out.stdout.includes("private-device-secret"), false);
  }
  assert.equal(engine.requests.length, 0);
  assert.equal(fs.existsSync(box.env.EVEROS_AUTH__CLIENT_CONFIG), false);
});

test("inspect is read-only and the server, host and displayed target must agree before submission", async t => {
  const engine = await startFakeEngine({modernInvitations:true});
  t.after(() => engine.close());
  const box = sandbox({client:null});
  const code = engine.url + "/#invite=" + encodeInvite(engine.url);
  const args = {code, expectedTarget:new URL(engine.url).host, expectedProject:"Review project"};
  const preview = await callJoinMcp({...args,action:"inspect"}, box.env);
  assert.equal(preview.answer.result.isError,false);
  assert.match(preview.answer.result.content[0].text,/Review project/);
  for (const invalid of [{expectedProject:"Finance"}, {expectedTarget:"example.org"}, {code:"https://example.org/#invite="+encodeInvite(engine.url)}, {action:"auto"}, {force:true}, {approved:true}]) {
    const {answer} = await callJoinMcp({...args,...invalid},box.env);
    assert.equal(answer.result.isError, true);
  }
  assert.equal(engine.only("POST", "/api/v3/collab/invites/redeem").length,0);
  assert.equal(fs.existsSync(box.env.EVEROS_AUTH__CLIENT_CONFIG),false);
});

test("pending, declined and verified existing invitations never create another account or application", async () => {
  for (const inviteStatus of ["joined","pending_approval","rejected"]) {
    const engine = await startFakeEngine({inviteStatus,projects: inviteStatus === "joined"
      ? [{id:"proj-joined",name:"Review project",access:"member"}] : []});
    const box = sandbox({url:engine.url,key:KEY});
    const file = box.env.EVEROS_AUTH__CLIENT_CONFIG;
    const before = fs.readFileSync(file,"utf8");
    try {
      const {answer} = await callJoinMcp({code:encodeInvite(engine.url)},box.env);
      assert.equal(answer.result.isError,inviteStatus === "rejected");
      const message = answer.result.content[0].text;
      assert.doesNotMatch(message,/#pair=/);
      if (inviteStatus !== "joined") assert.match(message,inviteStatus === "rejected" ? /declined/ : /waiting for administrator/);
      assert.equal(engine.only("POST","/api/v3/collab/invites/redeem").length,0);
      assert.equal(fs.readFileSync(file,"utf8"),before);
    } finally { await engine.close(); }
  }
});

test("authenticated project invitation reuses the key without a second approval or repeated redemption", async t => {
  const engine = await startFakeEngine();
  t.after(() => engine.close());
  const box = sandbox({url:engine.url,key:KEY});
  const args = {code:encodeInvite(engine.url),action:"join"};
  for (let attempt = 0; attempt < 2; attempt++) {
    const {answer,messages} = await callJoinMcp(args,box.env);
    assert.equal(answer.result.isError,false,answer.result.content[0].text);
    assert.ok(!messages.some(m=>m.method === "elicitation/create"));
    assert.doesNotMatch(answer.result.content[0].text,/#pair=|\/plugins\/accept/);
    assert.match(answer.result.content[0].text,/Review project/);
  }
  const calls = engine.only("POST","/api/v3/collab/invites/redeem");
  assert.equal(calls.length,1);
  assert.equal(calls[0].authorization, "Bearer " + KEY);
});

test("everos_join refuses to clobber another engine's saved profile unless force: true is passed, and preserves current when EVEROS_PROFILE is set", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: "http://other-engine.local:8200", key: "evk_other_engine" });
  const invite = encodeInvite(engine.url);
  try {
    const { answer: refused } = await callJoinMcp({ code: invite }, box.env);
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /saved connection to http:\/\/other-engine\.local:8200 is unchanged/);
    assert.match(refused.result.content[0].text, /local connection overrides/);
    assert.doesNotMatch(refused.result.content[0].text, /everos profile list/);
    assert.doesNotMatch(refused.result.content[0].text, /mv .*client\.json/);
    assert.equal(engine.only("POST", "/api/v3/collab/invites/redeem").length, 0);

    // Joining with EVEROS_PROFILE=work keeps current="default" untouched
    const { answer: work } = await callJoinMcp({ code: invite }, { ...box.env, EVEROS_PROFILE: "work" });
    assert.equal(work.result.isError, false);
    await confirmReview(work.result.content[0].text);
    const saved = JSON.parse(fs.readFileSync(box.env.EVEROS_AUTH__CLIENT_CONFIG, "utf8"));
    assert.equal(saved.default, "default");
    assert.equal(saved.url, "http://other-engine.local:8200");
    assert.equal(saved.profiles.work.url, engine.url);
    assert.equal(saved.profiles.work.key, KEY);
  } finally {
    await engine.close();
  }
});

test("disconnected mcp.js emits notifications/tools/list_changed when client.json is written externally", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ client: null });
  try {
    const child = spawn(process.execPath, [path.join(root, "mcp.js")], {
      cwd: root,
      env: { PATH: process.env.PATH, ...box.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const answers = [];
    let buf = "";
    let resolveListed;
    const sawListed = new Promise((resolve) => { resolveListed = resolve; });
    const sawListChanged = new Promise((resolve, reject) => {
      const killer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("did not emit tools/list_changed")); }, 5000);
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          answers.push(msg);
          if (msg.id === 2) resolveListed();
          if (msg.method === "notifications/tools/list_changed") {
            clearTimeout(killer);
            resolve();
          }
        }
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    await sawListed;
    fs.mkdirSync(path.dirname(box.env.EVEROS_AUTH__CLIENT_CONFIG), { recursive: true });
    fs.writeFileSync(
      box.env.EVEROS_AUTH__CLIENT_CONFIG,
      JSON.stringify({ url: engine.url, key: KEY, subject: "alice", assistants: { "codex": "default" } }),
      { mode: 0o600 },
    );
    await sawListChanged;
    child.stdin.end();
    await new Promise((res) => child.on("close", res));
    assert.ok(answers.some((a) => a.id === 2 && a.result.tools.map((t) => t.name).join() === "everos_join,everos_status,everos_project_init,everos_project_history"));
    assert.ok(answers.some((a) => a.method === "notifications/tools/list_changed"));
  } finally {
    await engine.close();
  }
});

test("a personal invitation cannot silently replace the OSS bootstrap identity", async () => {
  const url = "http://127.0.0.1:1";
  const box = sandbox({ client: { url, key: "evk_default_bootstrap", subject: "default" } });
  const file = box.env.EVEROS_AUTH__CLIENT_CONFIG;
  const before = fs.readFileSync(file, "utf8");
  const { answer } = await callJoinMcp({ code: encodeInvite(url) }, box.env);
  assert.equal(answer.result.isError, true);
  assert.match(answer.result.content[0].text, /could not verify|could not preview|may change your current identity/i);
  assert.doesNotMatch(answer.result.content[0].text, /evk_|evr-inv-/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("MCP everos_join attaches Authorization on same engine and refuses cross-engine replacement even if force: true is passed", async () => {
  const { redeemInvite } = await import("../hooks/scripts/lib/join.js");
  const { loadConfig } = await import("../hooks/scripts/lib/config.js");
  const engine = await startFakeEngine();
  const sameBox = sandbox({
    client: { url: engine.url, key: KEY, subject: "alice" },
  });
  const otherBox = sandbox({
    client: { url: "http://other-engine.local:8200", key: "evk_other_engine", subject: "bob" },
  });
  const invite = encodeInvite(engine.url);
  try {
    const { answer: same } = await callJoinMcp({ code: invite }, sameBox.env);
    assert.equal(same.result.isError, false);
    assert.doesNotMatch(same.result.content[0].text, /#pair=/);
    const sameCalls = engine.only("POST", "/api/v3/collab/invites/redeem");
    assert.equal(sameCalls.length, 1);
    assert.equal(sameCalls[0].authorization, "Bearer " + KEY, "same-engine join must still attach saved key");

    const { answer: blocked } = await callJoinMcp({ code: invite, force: true }, otherBox.env);
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /check the original invitation/);
    const savedUnchanged = JSON.parse(fs.readFileSync(otherBox.env.EVEROS_AUTH__CLIENT_CONFIG, "utf8"));
    assert.equal(savedUnchanged.url, "http://other-engine.local:8200");

    const switched = await redeemInvite({
      rawCode: invite,
      force: true,
      config: loadConfig(otherBox.env),
      env: otherBox.env,
    });
    assert.equal(switched.ok, true);
    const allCalls = engine.only("POST", "/api/v3/collab/invites/redeem");
    assert.equal(allCalls.length, 2);
    assert.equal(allCalls[1].authorization, undefined, "different-engine force switch must not send old engine key");
    const saved = JSON.parse(fs.readFileSync(otherBox.env.EVEROS_AUTH__CLIENT_CONFIG, "utf8"));
    assert.equal(saved.url, savedUnchanged.url);
    assert.equal(saved.key, savedUnchanged.key);
    assert.equal(loadConfig(otherBox.env).url, engine.url);
    assert.equal(loadConfig(otherBox.env).key, KEY);
  } finally {
    await engine.close();
  }
});

test("only an explicit local force can retry a rejected invitation anonymously, and success requires a verified identity", async () => {
  const { redeemInvite } = await import("../hooks/scripts/lib/join.js");
  const { loadConfig } = await import("../hooks/scripts/lib/config.js");
  for (const verified of [false, true]) {
    const engine = await startFakeEngine({
      subject: "bob",
      redeemFn: (_body, auth) => auth
        ? { status: 401, error: "invalid or revoked key" }
        : { subject_id: "bob", project_id: "proj-joined", key: verified ? KEY : "evk_unverified", status: "joined", access: "member", key_reused: false },
    });
    const box = sandbox({ client: { url: engine.url, key: "evk_revoked_key", subject: "bob" } });
    const invite = encodeInvite(engine.url);
    const file = box.env.EVEROS_AUTH__CLIENT_CONFIG;
    const before = fs.readFileSync(file, "utf8");
    try {
      const { answer } = await callJoinMcp({ code: invite }, box.env);
      assert.equal(answer.result.isError, true);
      assert.match(answer.result.content[0].text, /saved key was rejected.*Nothing was redeemed.*personal connection code/);
      assert.equal(engine.only("POST", "/api/v3/collab/invites/redeem").length, 0, "verify before opening the review");
      assert.ok(fs.readFileSync(file, "utf8") === before, "the model cannot force a new identity");

      const result = await redeemInvite({ rawCode: invite, force: true, config: loadConfig(box.env), env: box.env });
      assert.deepEqual(engine.only("POST", "/api/v3/collab/invites/redeem").map(r => r.authorization), ["Bearer evk_revoked_key", undefined]);
      const issued = verified ? KEY : "evk_unverified";
      assert.deepEqual(engine.only("GET", "/api/v3/me").map(r => r.authorization), ["Bearer evk_revoked_key", "Bearer " + issued]);
      assert.deepEqual(engine.only("GET", "/api/v3/me/assistant-scope").map(r => r.authorization), verified ? ["Bearer " + KEY] : []);
      assertNoCredentials(JSON.stringify(result));
      assert.equal(result.ok, verified);
      assert.match(result.message, verified ? /connected.*Project access has not been verified yet/ : /could not be verified.*without resubmitting/);
      assert.doesNotMatch(result.message, /bob|proj-joined|evk_/);
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).key, "evk_revoked_key");
      assert.equal(loadConfig(box.env).key, issued, "retain the legacy credential locally for recovery");
    } finally {
      await engine.close();
    }
  }
});

test("recall skips searching when the user prompt contains an invite code so codes never leak to another engine", async () => {
  const engine = await startFakeEngine();
  const box = sandbox({ url: engine.url, key: KEY });
  const otherInvite = encodeInvite("https://other-team.example.com");
  try {
    const res = await runHookScript(
      hookScript,
      { session_id: "s-leak-check", prompt: `Please join EverOS with ${otherInvite}` },
      box.env,
    );
    assertInvitationPassed(res);
    assert.equal(engine.requests.length, 0, "no recall or redemption on the saved service");
  } finally {
    await engine.close();
  }
});

test("a pending invitation asks for membership review before discussing automatic memory", async (t) => {
  if (!isCodex) return t.skip("Codex-specific hook review");
  const engine = await startFakeEngine({ workspaceOnly: true });
  const box = sandbox({ url: engine.url, key: KEY });
  try {
    const { answer } = await callJoinMcp({ code: encodeInvite(engine.url) }, box.env);
    const text = answer.result.content[0].text;
    assert.equal(answer.result.isError, false);
    assert.doesNotMatch(text, /\/hooks|Settings → Hooks|memory is active from your next message/);
    await confirmReview(text, "", false);
  } finally {
    await engine.close();
  }
});

test("authenticated everos_join never sends names or emails from local or global Git config", async () => {
  const { execFileSync } = await import("node:child_process");
  const engine = await startFakeEngine();
  const repoA = tempDir("everos-repo-a-");
  const repoB = tempDir("everos-repo-b-");
  const nonGitDir = tempDir("everos-nongit-");
  execFileSync("git", ["init", "-q", repoA]);
  execFileSync("git", ["-C", repoA, "config", "user.name", "Juwei Yue"]);
  execFileSync("git", ["-C", repoA, "config", "user.email", "juwei@example.com"]);
  execFileSync("git", ["init", "-q", repoB]);
  execFileSync("git", ["-C", repoB, "config", "user.name", "Other User"]);
  const invite = encodeInvite(engine.url);
  try {
    // 1. A repository-local name or address cannot identify an applicant.
    const box1 = sandbox({ url: engine.url, key: KEY });
    const env1 = { ...box1.env, GIT_CONFIG_NOSYSTEM: "1" };
    const r1 = await callJoinMcp({ code: invite, cwd: repoA }, env1, { choice: "accept" });
    assert.equal(r1.answer.result.isError, false);
    assert.doesNotMatch(r1.answer.result.content[0].text, /#pair=/);
    const c1 = engine.only("POST", "/api/v3/collab/invites/redeem").at(-1);
    assert.equal(c1.body.display_name, undefined);
    assert.equal(c1.body.email, undefined);
    assert.equal("cwd" in c1.body, false, "cwd is local-only and must never be sent to backend DTO");

    // 2. Host workspace metadata cannot change the authenticated person.
    const box2 = sandbox({ url: engine.url, key: KEY });
    const env2 = { ...box2.env, GIT_CONFIG_NOSYSTEM: "1" };
    const r2 = await callJoinMcp(
      { code: invite },
      env2,
      { choice: "accept", meta: { "x-codex-turn-metadata": { workspaces: { [repoA]: { has_changes: true } } } } },
    );
    assert.equal(r2.answer.result.isError, false);
    assert.doesNotMatch(r2.answer.result.content[0].text, /#pair=/);
    const c2 = engine.only("POST", "/api/v3/collab/invites/redeem").at(-1);
    assert.equal(c2.body.display_name, undefined);
    assert.equal(c2.body.email, undefined);

    // 3. Multi-workspace _meta is ambiguous and must NOT pick arbitrarily; falls back to --global (absent here).
    const box3 = sandbox({ url: engine.url, key: KEY });
    const env3 = { ...box3.env, GIT_CONFIG_NOSYSTEM: "1" };
    const r3 = await callJoinMcp(
      { code: invite },
      env3,
      { choice: "accept", meta: { "x-codex-turn-metadata": { workspaces: { [repoA]: {}, [repoB]: {} } } } },
    );
    assert.doesNotMatch(r3.answer.result.content[0].text, /#pair=/);
    const c3 = engine.only("POST", "/api/v3/collab/invites/redeem").at(-1);
    assert.equal(c3.body.display_name, undefined);
    assert.equal(c3.body.email, undefined);

    // 4. Even when local lookup is unavailable, never send the global Git profile.
    const box4 = sandbox({ url: engine.url, key: KEY });
    fs.writeFileSync(path.join(box4.home, ".gitconfig"), "[user]\n\tname = Global User\n\temail = global@example.com\n");
    const env4 = { ...box4.env, GIT_CONFIG_NOSYSTEM: "1" };
    for (const badCwd of [root, path.join(root, "hooks"), "./relative", "/nonexistent/everos-dir-xyz", nonGitDir]) {
      const r4 = await callJoinMcp({ code: invite, cwd: badCwd }, env4, { choice: "accept" });
      assert.equal(r4.answer.result.isError, false, `badCwd=${badCwd}`);
      assert.doesNotMatch(r4.answer.result.content[0].text, /#pair=/);
      const c4 = engine.only("POST", "/api/v3/collab/invites/redeem").at(-1);
      assert.equal(c4.body.display_name, undefined, `badCwd=${badCwd}`);
      assert.equal(c4.body.email, undefined, `badCwd=${badCwd}`);
    }
  } finally {
    await engine.close();
  }
});

test("PreToolUse tool-guard never re-emits the invitation while honoring personal deny and allowing upload-off", async () => {
  const { updateState } = await import("../hooks/scripts/lib/state.js");
  const box = sandbox({ client: null });
  const repo = tempDir("everos-guard-repo-");
  const toolName = isCodex ? "mcp__everos__everos_join" : "mcp__plugin_everos_everos__everos_join";
  const otherTool = isCodex ? "mcp__everos__memory_search" : "mcp__plugin_everos_everos__memory_search";

  // Allowed join without cwd injects workspace cwd.
  const injected = await runHookScript(
    "hooks/scripts/tool-guard.js",
    { session_id: "s-join", hook_event_name: "PreToolUse", tool_name: toolName, tool_input: { code: "evr-inv-abc" }, cwd: repo },
    box.env,
  );
  assert.equal(injected.code, 0);
  assert.equal(injected.stdout, "", "do not echo a credential to inject workspace metadata");

  // Already has cwd, or already has both name & email, or cwd inside plugin root, or other tool -> no rewrite.
  for (const payload of [
    { tool_name: toolName, tool_input: { code: "evr-inv-abc", cwd: repo }, cwd: repo },
    { tool_name: toolName, tool_input: { code: "evr-inv-abc", name: "A", email: "a@b.c" }, cwd: repo },
    { tool_name: toolName, tool_input: { code: "evr-inv-abc" }, cwd: root },
    { tool_name: toolName, tool_input: { code: "evr-inv-abc" }, cwd: "/nonexistent/everos-guard-xyz" },
    { tool_name: otherTool, tool_input: { query: "hi" }, cwd: repo },
  ]) {
    const out = await runHookScript(
      "hooks/scripts/tool-guard.js",
      { session_id: "s-join", hook_event_name: "PreToolUse", ...payload },
      box.env,
    );
    assert.equal(out.code, 0);
    assert.equal(out.stdout, "", `expected no rewrite for ${JSON.stringify(payload)}`);
  }

  // /everos:off allows everos_join (without echoing invitation credentials), while /everos:personal denies it.
  updateState(box.dataDir, "s-off", { upload: false });
  const offRes = await runHookScript(
    "hooks/scripts/tool-guard.js",
    { session_id: "s-off", hook_event_name: "PreToolUse", tool_name: toolName, tool_input: { code: "evr-inv-abc" }, cwd: repo },
    box.env,
  );
  assert.equal(offRes.code, 0);
  assert.equal(offRes.stdout, "", "upload off must not block everos_join or echo invitation credentials");

  updateState(box.dataDir, "s-personal", { destination: "personal" });
  const personalRes = await runHookScript(
    "hooks/scripts/tool-guard.js",
    { session_id: "s-personal", hook_event_name: "PreToolUse", tool_name: toolName, tool_input: { code: "evr-inv-abc" }, cwd: repo },
    box.env,
  );
  assert.equal(personalRes.json?.hookSpecificOutput?.permissionDecision, "deny");
  assert.equal(personalRes.json?.hookSpecificOutput?.updatedInput, undefined);
});
