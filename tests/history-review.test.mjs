import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectDirectory, preview, start, resume } from "../scripts/history/tasks.mjs";
import { projectInfo } from "../scripts/history/project-scope.mjs";
import { cliPreview, offerReview, projectTool } from "../scripts/history/project-interaction.mjs";
import { importQuestion } from "../scripts/history/choice.mjs";
import { briefs, previewDetails, reviewHistory, reviewPlan, reviewTitles } from "../scripts/history/review.mjs";

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "history-review-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "work");
  const codex = path.join(root, "codex");
  fs.mkdirSync(path.join(codex, "sessions"), { recursive: true });
  fs.mkdirSync(workspace);
  const projects = ["P", "Q"].map(id => {
    const repo = path.join(workspace, id);
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@example.org:team/" + id + ".git"]);
    return { id, name: "Project " + id, access: "member",
      anchors: [{ kind: "git_remote", value: "https://example.org/team/" + id }] };
  });
  const posts = [];
  const engine = { projects, verdict: "suggest", bound: false };
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const route = new URL(url).pathname.slice("/api/v3".length);
    const ok = data => Response.json({ data });
    if (route === "/me") return ok({ subject: { id: "ada" }, projects });
    if (route === "/me/recording-check") return ok({pause:false});
    if (route.endsWith("/profile")) return ok({markdown: engine.profile || ""});
    if (route.endsWith("/repository-wiki")) return ok(engine.wiki ?? {pages:[]});
    if (route === "/imports" && opts.method === "GET") {
      const offset = Number(new URL(url).searchParams.get("offset"));
      const all = engine.imports ?? [];
      return ok({ items: all.slice(offset, offset + 2).map(({ id, state }) => ({ id, state })), total: all.length });
    }
    if (route.startsWith("/imports/") && opts.method === "GET") {
      return ok(engine.imports.find(item => route === "/imports/" + item.id));
    }
    if (route.startsWith("/projects/")) return ok(projects.find(p => route.endsWith("/" + p.id)));
    if (route.startsWith("/sessions/")) return engine.bound ? ok({ project_id: null, last_seq: 1 })
      : Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
    posts.push({ route, body: JSON.parse(opts.body), redirect: opts.redirect });
    engine.onPost?.(posts.length);
    if (engine.down) throw new Error("unavailable");
    if (route === "/imports") return ok({id:"batch"});
    return ok({ verdict: engine.verdict, reviewer: engine.reviewer, reason: engine.reason, draft: engine.draft });
  });
  function session(id, cwd = workspace, tools = [], text = "private raw fixture text") {
    const timestamp = new Date(Date.now() - 90000).toISOString();
    const rows = [
      { type: "session_meta", payload: { id, cwd, timestamp } },
      { type: "response_item", timestamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
      ...tools.map(([name, args], i) => ({ type: "response_item", timestamp,
        payload: { type: "function_call", call_id: "call" + i, name, arguments: JSON.stringify(args) } })),
    ];
    const file = path.join(codex, "sessions", "rollout-" + id + ".jsonl");
    fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
    fs.appendFileSync(path.join(codex, "session_index.jsonl"), JSON.stringify({ id, thread_name: "Safe title" }) + "\n");
    return file;
  }
  const ctx = { dir: path.join(root, "data"), host: "codex", fingerprint: "fp", sourceRoots: { codex },
    config: { url: "https://engine.invalid", key: "fixture", subject: "ada", dataDir: root } };
  const run = input => {
    const file = path.join(root, "approval.json");
    fs.writeFileSync(file, JSON.stringify(input));
    return reviewHistory(ctx, file);
  };
  return { workspace, ctx, engine, posts, session, run };
}

test("preview groups by strong Git evidence, preserves scope and flags cross-repo work", async t => {
  const { ctx, workspace, posts, session } = fixture(t);
  const repo = path.join(workspace, "P");
  const edit = ["Edit", { file_path: path.join(repo, "main.py") }];
  const exec = ["exec_command", { workdir: path.join(workspace, "Q") }];
  fs.symlinkSync(path.dirname(workspace), path.join(workspace, "escape"), "dir");
  session("direct", repo, [edit]);
  session("parent", workspace, [["exec_command", { workdir: workspace }], edit]);
  session("mixed", workspace, [edit, exec]);
  for (const dir of ["old", "other"]) execFileSync("git", ["init", "-q", path.join(workspace, dir)]);
  session("multi_unknown", workspace, ["old", "other"].map(workdir => ["exec_command", { workdir }]));
  session("conflict", repo, [exec]);
  session("outside", repo, [["exec_command", { workdir: "../.." }]]);
  session("link", repo, [["exec_command", { workdir: "../escape" }]]);
  session("secret", repo, [], "do not share");
  session("plain", workspace, [["exec_command", { cmd: "cd P" }]]);
  const data = await preview(ctx, workspace, 1);
  const byId = Object.fromEntries(data.sessions.map(e => [e.source_session_id, e]));
  assert.deepEqual(data.groups, { recommend: 1, review: 7, fixed: 0, exclude: 1 });
  assert.equal(byId.direct.prescreen.suggested_project_id, "P");
  assert.equal(byId.parent.prescreen.suggested_project_id, "P");
  assert.equal(byId.parent.project_id, null);
  assert.equal(byId.parent.suggested_project_name, "Project P");
  for (const k of ["mixed", "conflict", "multi_unknown"]) assert.equal(byId[k].prescreen.reason, "mixed_projects", k);
  for (const k of ["outside", "link"]) assert.equal(byId[k].prescreen.reason, "outside_workspace");
  assert.equal(byId.secret.prescreen.reason, "privacy_hold");
  assert.deepEqual(briefs(ctx, data.preview_id), [{ number: byId.plain.number, source_key: byId.plain.source_key, title: "Safe title" }]);
  assert.ok(!JSON.stringify(data).includes("fixture text"));
  assert.deepEqual(posts, []);
});

test("a transient Git timeout can recover, missing evidence stays unknown", t => {
  const { workspace, engine } = fixture(t);
  const directory = path.join(workspace, "Q");
  const run = childProcess.execFileSync;
  let attempts = 0;
  let errorCode = "ETIMEDOUT";
  t.mock.method(childProcess, "execFileSync", (cmd, args, options) => {
    if (cmd === "git" && args.includes("rev-parse") && ++attempts !== 2) {
      throw Object.assign(new Error("probe failed"), { code: errorCode });
    }
    return run(cmd, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const inspect = () => inspectDirectory(directory, engine.projects);
  assert.deepEqual(inspect().matches.map(match => match.id), ["Q"]);
  assert.equal(attempts, 2);
  assert.equal(inspect().readable, false);
  assert.equal(attempts, 4);
  errorCode = "EACCES";
  assert.equal(inspect().readable, false);
  assert.equal(attempts, 5);
});

test("Git matches require the same project and fresh evidence, and can leave recommendations", async t => {
  const { ctx, workspace, posts, session, run, engine } = fixture(t);
  const repo = path.join(workspace, "P");
  const file = session("old", repo);
  session("direct", repo);
  session("other", path.join(workspace, "Q"));
  session("held", repo, [], "personal only");
  const data = await preview(ctx, workspace, 1);
  fs.appendFileSync(file, "changed");
  const { source_key, number } = data.sessions.find(e => e.source_session_id === "direct");
  assert.deepEqual(briefs(ctx, data.preview_id), []);
  for (const bad of ["", "../Q", 42, "P".repeat(65)]) {
    assert.throws(() => briefs(ctx, data.preview_id, bad), /Invalid project/);
  }
  assert.deepEqual(briefs(ctx, data.preview_id, "P".repeat(64)), []);
  assert.deepEqual(briefs(ctx, data.preview_id, "P"), [{ source_key, number, title: "Safe title" }]);
  const summary = "Retry test passed";
  const input = { approved: true, project_id: "P", preview_id: data.preview_id, summaries: [{ source_key, summary }] };
  await assert.rejects(run({ ...input, project_id: "Q" }), /unique Git match/);
  assert.deepEqual(posts, []);
  for (const [verdict, reason, group] of [
    ["suggest", "useful", "recommend"], ["uncertain", "low_team_value", "review"],
    ["mixed", "mixed_work", "review"], ["privacy_hold", "useful", "exclude"],
  ]) {
    Object.assign(engine, { verdict, reason });
    assert.deepEqual((await run(input)).results, [{ source_key, verdict, reason, group }]);
  }
  engine.down = true;
  assert.equal((await run(input)).results[0].group, "review");
  assert.deepEqual(posts.map(p => p.body), Array(5).fill({ approved: true, summary }));
  execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "git@example.org:team/Q.git"]);
  await assert.rejects(run(input), /changed/);
  execFileSync("git", ["-C", repo, "remote", "remove", "origin"]);
  await assert.rejects(run(input), /changed/);
  assert.equal(posts.length, 5);
});

test("review plan prefers drafts, then Wiki, then matching checkout and never changes scope", async t => {
  const { ctx, engine, posts, workspace, session } = fixture(t);
  const repo = path.join(workspace,"P");
  const file = session("one",repo);
  const original = fs.readFileSync(file, "utf8").trim().split("\n").at(-1);
  fs.appendFileSync(file, original+"\n"+original+"\n");
  const old = new Date(Date.now()-60000);
  fs.utimesSync(file,old,old);
  session("other",workspace);
  const parent = await preview(ctx,workspace,1);
  const manual = await reviewPlan(ctx,{project:"P",preview:parent.preview_id});
  assert.equal(manual.status,"manual");
  const data = await preview(ctx,repo,1);
  const args = {project:"P", preview:data.preview_id};
  for (const description of ["", "  ", "x".repeat(513), "/Users/ada/abc", "keep private", "abc\nxyz"]) {
    await assert.rejects(reviewPlan(ctx,{...args, description}),/description/);
  }
  assert.equal((await reviewPlan(ctx,args)).source,"repository_name");
  assert.equal((await reviewPlan(ctx,{...args,description:"x".repeat(512)})).source,"repository");
  engine.wiki = {project_id:"P", pages:[{title:"Replay", description:"Deduplicate jobs",body:"hidden raw text"}]};
  const wiki = await reviewPlan(ctx,args);
  assert.equal(wiki.source,"repository_wiki");
  assert.equal(wiki.description,"Project P — Replay Deduplicate jobs");
  engine.profile = "## Current draft\nNew plans\nsecret=unseen";
  const draft = await reviewPlan(ctx,{...args,description:"Ignored"});
  assert.equal(draft.source,"profile");
  assert.equal(draft.description,"Project P — Current draft New plans");
  assert.deepEqual(posts,[]);
  const batch = {...args, numbers:"1", approved:true, plan:draft.plan};
  await assert.rejects(reviewTitles(ctx,{...batch,preview:parent.preview_id}),/plan/);
  engine.profile = "New unseen version";
  Object.assign(engine, { reviewer:"jev",reason:"useful" });
  const result = await reviewTitles(ctx,batch);
  assert.deepEqual(result.recommended,[1]);
  assert.equal(posts[0].body.background.description,draft.description);
  assert.equal(posts.length,1);
});

test("native title review uses only approved original numbers and counts successful JEV results", async t => {
  const {ctx, workspace, posts, session, engine} = fixture(t);
  const repo = path.join(workspace, "P");
  session("candidate", repo);
  session("hidden", repo, [], "personal only");
  const data = await preview(ctx, workspace, 1);
  assert.equal(data.model_review.status, "not_run");
  assert.equal(data.model_review.eligible, 1);
  const n = data.sessions.find(r => r.source_session_id === "candidate").number;
  engine.profile = "Draft scope";
  const { plan } = await reviewPlan(ctx, { preview:data.preview_id, project:"P" });
  const args = { preview: data.preview_id, project: "P", numbers: String(n), approved: true, plan };
  for (const change of [{ plan: undefined }, { plan:"../bad" }, { approved: false }, { approved: "true" }, { approved: undefined },
    { project: "Q" }, { project: undefined }, { preview: undefined },
    ...[undefined, "0", "1,2", "1,1", "1,", "9".repeat(120), Array.from({length:21}, (_,i)=>i+1).join(",")].map(numbers => ({numbers}))]) {
    await assert.rejects(reviewTitles(ctx, { ...args, ...change }));
  }
  assert.deepEqual(posts, []);
  Object.assign(engine, { reviewer: "jev", reason: "low_team_value", verdict: "uncertain" });
  const reviewed = await reviewTitles(ctx, args);
  assert.equal(reviewed.jev_reviewed, 1);
  assert.deepEqual(reviewed.results, [{ number:n, short:true, reviewer:"jev", reason:"low_team_value", verdict:"uncertain", group:"review" }]);
  assert.deepEqual(posts[0].body, {approved:true, summary:"Safe title",
    background:{source:"profile",description:"Project P — Draft scope",git_match:true}});
  Object.assign(engine, { reason:"useful", verdict:"privacy_hold" });
  const held = await reviewTitles(ctx, args);
  assert.deepEqual(held.useful, [n]);
  assert.deepEqual(held.privacy_hold, [n]);
  assert.deepEqual(held.recommended, []);
  engine.verdict = "suggest";
  assert.deepEqual((await reviewTitles(ctx, args)).recommended, []); // Only one message.
  engine.reviewer = undefined;
  assert.deepEqual((await reviewTitles(ctx, args)).recommended, []);
  engine.reviewer = "other";
  assert.equal((await reviewTitles(ctx, args)).jev_reviewed, 0);
  engine.down = true;
  const failed = await reviewTitles(ctx, args);
  assert.equal(failed.jev_reviewed, 0);
  assert.equal(failed.results[0].group, "review");
});

test("only approved unmatched summaries reach review; stale, mixed and private input never do", async t => {
  const { ctx, workspace, engine, posts, session, run } = fixture(t);
  const file = session("one");
  session("two", path.join(workspace, "Q"));
  const data = await preview(ctx, workspace, 1);
  const malformed = path.join(ctx.dir, "invalid.json");
  fs.writeFileSync(malformed, "sensitive-fixture");
  await assert.rejects(reviewHistory(ctx, malformed), error => !error.message.includes("sensitive-fixture"));
  await assert.rejects(run({ approved: true, project_id: "P", experience_id: "../x" }), /experience_id/);
  const row = id => data.sessions.find(s => s.source_session_id === id);
  const summary = { source_key: row("one").source_key, summary: "Fix P imports" };
  const input = { approved: true, project_id: "P", preview_id: data.preview_id, summaries: [summary] };
  for (const change of [{ approved: "true" }, { project_id: "../bad" }, { transcript: "extra" },
    { summaries: [summary, summary] }, { summaries: [summary, { ...summary, source_key: row("two").source_key }] },
    ...["", "x".repeat(513), "payroll", "a@b.com", "api_key=123", "/Users/ada/repo"].map(text => ({ summaries: [{ ...summary, summary: text }] }))]) {
    await assert.rejects(run({ ...input, ...change }));
  }
  engine.projects[0].access = "viewer";
  await assert.rejects(run(input), /writable/);
  engine.projects[0].access = "member";
  engine.bound = true;
  await assert.rejects(run(input), /changed/);
  const locked = await preview(ctx, workspace, 1);
  assert.equal(locked.groups.fixed, 2);
  await assert.rejects(start(ctx, locked.preview_id, [{ source_key: summary.source_key, destination: "project", project_id: "P" }]), /cannot move/);
  engine.bound = false;
  assert.deepEqual(posts, []);
  assert.equal((await run(input)).results[0].group, "recommend");
  assert.deepEqual(posts, [{ route: "/collab/projects/P/history-review", body: { approved: true, summary: summary.summary }, redirect: "error" }]);
  engine.down = true;
  assert.equal((await run(input)).results[0].group, "review");
  engine.down = false;
  engine.verdict = "privacy_hold";
  assert.equal((await run(input)).results[0].group, "exclude");
  fs.appendFileSync(file, "\n");
  await assert.rejects(run(input), /changed/);
  assert.equal(posts.length, 3);
  engine.verdict = "suggest";
  const experience = { approved: true, project_id: "P", experience_id: "memory1" };
  assert.equal((await run(experience)).verdict, "unavailable");
  engine.draft = { content: "Replay passed", at: new Date().toISOString(), origin_id: "experience-" + "c".repeat(64) };
  assert.deepEqual((await run(experience)).draft, engine.draft);
  assert.deepEqual(posts.at(-1).body, { approved: true, experience_id: "memory1" });
  assert.ok(!fs.existsSync(path.join(ctx.dir, "tasks")));
});

test("explicit details retain preview numbers, hide private and stale titles, and need no network", async t => {
  const { ctx, workspace, session } = fixture(t);
  const repo = path.join(workspace, "P");
  const changed = session("changed", repo);
  session("clean", repo);
  session("hold", repo, [], "do not share");
  session("privateTitle", repo);
  session("blank", repo);
  session("path", repo);
  session("old", repo);
  session("length", repo);
  session("long", repo);
  const index = path.join(ctx.sourceRoots.codex, "session_index.jsonl");
  for (const [id, thread_name] of Object.entries({
    privateTitle: "personal only", blank: "", path: "see /tmp/private", length: "x".repeat(96), long: "x".repeat(97),
  })) fs.appendFileSync(index, JSON.stringify({ id, thread_name }) + "\n");
  const data = await preview(ctx, workspace, 1);
  const n = id => data.sessions.find(s => s.source_session_id === id).number;
  assert.ok(!JSON.stringify(data).includes("Safe title"));
  const file = path.join(ctx.dir, "previews", data.preview_id + ".json");
  const saved = JSON.parse(fs.readFileSync(file));
  Object.assign(saved.entries[n("old") - 1], { time_unknown: true, blocked: "test private error",
    prescreen: { group: "exclude", reason: "blocked" } });
  fs.writeFileSync(file, JSON.stringify(saved));
  fs.appendFileSync(changed, "\n");
  const before = fs.readFileSync(file, "utf8");
  const count = globalThis.fetch.mock.callCount();
  const details = previewDetails(ctx, data.preview_id);
  const detail = id => details[n(id) - 1];
  assert.equal(detail("clean").title, "Safe title");
  assert.equal(detail("clean").reason, "git_remote");
  assert.equal(detail("clean").short, true);
  assert.equal(detail("changed").title_status, "changed");
  assert.equal(detail("blank").title_status, "missing");
  assert.equal(detail("hold").reason, "privacy_hold");
  assert.equal(detail("hold").privacy_signal, "user_message");
  assert.equal(detail("privateTitle").privacy_signal, "title");
  assert.equal(detail("privateTitle").title, null);
  assert.equal(detail("old").reason, "unknown_activity");
  assert.equal(detail("length").title.length, 96);
  for (const id of ["changed", "hold", "old", "path", "blank", "long"]) assert.equal(detail(id).title, null);
  assert.deepEqual(previewDetails(ctx, data.preview_id, String(n("clean"))), [detail("clean")]);
  assert.doesNotMatch(JSON.stringify(details), /fixture text|test private error|source_key|session_id|\/tmp/);
  for (const invalid of ["0", "", "1,", "-1", "1-3", "999", "1,".repeat(100) + "1"]) {
    assert.throws(() => previewDetails(ctx, data.preview_id, invalid));
  }
  assert.throws(() => previewDetails({ ...ctx, fingerprint: "mismatch" }, data.preview_id));
  assert.equal(globalThis.fetch.mock.callCount(), count);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("native review isolates changes before and during a batch without resending or renumbering", async t => {
  const { ctx, workspace, posts, session, engine } = fixture(t);
  const repo = path.join(workspace, "P");
  const ids = ["old", "first", "during", "blank", "unsafe", "last"];
  const files = ids.map(id => session(id, repo));
  const index = path.join(ctx.sourceRoots.codex, "session_index.jsonl");
  for (const [id, thread_name] of Object.entries({ blank: "", unsafe: "/tmp/hidden", first: "Alpha", last: "Omega" })) {
    fs.appendFileSync(index, JSON.stringify({ id, thread_name }) + "\n");
  }
  const data = await preview(ctx, repo, 1);
  const numbers = ids.map(id => data.sessions.find(r => r.source_session_id === id).number);
  const args = { project: "P", preview: data.preview_id };
  const { plan } = await reviewPlan(ctx, args);
  const batch = { ...args, plan, approved: true, numbers: numbers.join(",") };
  fs.appendFileSync(files[0], "\n");
  engine.reviewer = "jev";
  engine.reason = "useful";
  engine.onPost = count => { if (count === 1) fs.unlinkSync(files[2]); };
  await assert.rejects(reviewTitles(ctx, { ...batch, numbers: numbers[1] + ",99" }));
  assert.equal(posts.length, 0);
  const result = await reviewTitles(ctx, batch);
  assert.deepEqual(result.results.map(r => r.number), numbers);
  assert.deepEqual(result.results.map(r => r.reason),
    ["changed", "useful", "changed", "missing_title", "unsafe_title", "useful"]);
  assert.deepEqual(result.skipped, [numbers[0], ...numbers.slice(2, 5)]);
  assert.deepEqual(result.useful, [numbers[1], numbers[5]]);
  assert.equal(result.jev_reviewed, 2);
  assert.deepEqual(result.recommended, []);
  assert.doesNotMatch(JSON.stringify(result), /hidden|fixture|Alpha|Omega|source_key/);
  const none = await reviewTitles(ctx, { ...batch, numbers: result.skipped.join(",") });
  assert.equal(none.jev_reviewed, 0);
  assert.ok(none.results.every(r => r.verdict === "skipped" && !r.reviewer && r.group === "exclude"));
  assert.deepEqual(posts.map(p => p.body.summary), ["Alpha", "Omega"]);
});

test("repository hints use tracked domain evidence only and never bypass approval or a profile", async t => {
  const { ctx, workspace, posts, session, engine } = fixture(t);
  const repo = path.join(workspace, "P");
  for (const dir of ["src/core/service/inventory", "docs", "tests", "src/shop/model", "scripts"]) fs.mkdirSync(path.join(repo, dir), {recursive:true});
  for (const file of ["stock_ledger.py", "ledger_checks.py", "ledger_rules.py", "secret_orders.py"]) {
    fs.writeFileSync(path.join(repo, "src/core/service/inventory", file), "private raw source");
  }
  fs.writeFileSync(path.join(repo, "docs/design.md"), "## Stock Ledger\nInventory uses SKU and FIFO. SKU follows FIFO.\n");
  fs.writeFileSync(path.join(repo, "tests/example.py"), "");
  fs.writeFileSync(path.join(repo, "scripts/eval_restock.py"), "");
  fs.writeFileSync(path.join(repo, "src/shop/model/scoring.py"), "scorer-1.1 scorer-1.2");
  execFileSync("git", ["-C", repo, "add", "."]);
  fs.writeFileSync(path.join(repo, "docs/local.md"), "LOCALXYZ LOCALXYZ");
  session("one", repo);
  const args = { project: "P", preview: (await preview(ctx, repo, 1)).preview_id };
  const initial = await reviewPlan(ctx, args);
  assert.equal(initial.source, "repository_name");
  const hints = initial.domain_hints.join(" ");
  for (const term of [/inventory/i, /ledger/i, /SKU/, /FIFO/, /restock/, /scorer/]) assert.match(hints, term);
  assert.doesNotMatch(hints, /\bcore\b|service|private|secret|orders|example|LOCALXYZ|[/.]/i);
  const description = "Inventory management using FIFO and SKU";
  const final = await reviewPlan(ctx, { ...args, description });
  assert.equal(final.description, description);
  assert.equal(posts.length, 0);
  engine.profile = "Draft scope";
  assert.equal((await reviewPlan(ctx, args)).domain_hints, undefined);
  await reviewTitles(ctx, { ...args, plan: final.plan, numbers: "1", approved: true });
  assert.deepEqual(posts[0].body.background, { source: "repository", description, git_match: true });
});

test("agent preview needs specific consent and emits only short evidence from eligible sessions", async t => {
  const { ctx, workspace, posts, session, engine } = fixture(t);
  const repo = path.join(workspace, "P");
  const file = session("feature", repo, [], "Fix duplicate invoice imports");
  const append = (role, text) => fs.appendFileSync(file, JSON.stringify({
    type: "response_item", timestamp: new Date(Date.now()-70000).toISOString(),
    payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
  }) + "\n");
  append("assistant", "hidden assistant response");
  append("user", "hidden middle question");
  append("user", "Confirm idempotency");
  append("user", "continue");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file, old, old);
  session("private", repo, [], "do not share private details");
  session("credential", repo, [], "API Key: actualValue123");
  session("terms", repo, [], "检查 API Key 配置逻辑");
  session("path", repo, [], "Fix /Users/ada/work/app.py import");
  session("optout", repo, [], "personal only");
  session("unmatched", path.join(repo, ".."), [], "other workspace");
  fs.writeFileSync(path.join(repo, "README.md"), "# Shop\nInvoice automation\nsecret=unseen");
  const options = { agentReview: true, approved: true };
  for (const approved of [undefined, false, "true", 1]) {
    await assert.rejects(preview(ctx, repo, 1, { ...options, approved }), /approval/);
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const plain = await preview(ctx, repo, 1);
  assert.doesNotMatch(JSON.stringify(plain), /invoice imports|idempotency/i);
  const output = await preview(ctx, repo, 1, options);
  assert.equal(output.mode, "agent_review");
  assert.equal(output.projects[0].source, "readme");
  assert.match(output.projects[0].description, /Invoice automation/);
  assert.equal(output.rows.length, 2);
  assert.deepEqual(output.omitted.map(x => x.reason).sort(), ["local_path", "privacy_hold"]);
  assert.equal(output.omitted.flatMap(x => x.numbers).length, output.total - output.rows.length);
  const evidence = JSON.stringify(output);
  assert.match(evidence, /Fix duplicate invoice imports/);
  assert.match(evidence, /Confirm idempotency/);
  assert.match(evidence, /technical_term/);
  assert.match(evidence, /local_path/);
  assert.doesNotMatch(evidence, /hidden|continue|actualValue|private details|other workspace|unseen|Users|app.py|source_key|session_id/);
  const manifest = fs.readFileSync(path.join(ctx.dir, "previews", output.preview_id + ".json"), "utf8");
  assert.doesNotMatch(manifest, /invoice imports|idempotency|automation|actualValue|\/Users\/ada/i);
  const excluded = output.omitted.find(r => r.reason === "privacy_hold").numbers[0];
  await assert.rejects(start(ctx, output.preview_id, [{ number: excluded, destination: "project", project_id: "P" }]), /blocked/);
  for (const number of [0, "1", 1.2, 100000, null]) {
    await assert.rejects(start(ctx, output.preview_id, [{ number, destination: "personal" }]));
  }
  engine.profile = "Draft project description";
  const second = await preview(ctx, repo, 1, options);
  assert.equal(second.projects[0].source, "profile");
  assert.equal(second.projects[0].description, engine.profile);
  assert.deepEqual(posts, []);
});

test("host evidence caps Unicode, discards noise and keeps preview text out of registration", async t => {
  const { agentEvidence } = await import("../scripts/history/agent-review.mjs");
  const user = content => ({ role: "user", content });
  const fields = agentEvidence({ title: "航".repeat(100), snippet: "球".repeat(80) },
    [user("修".repeat(200)), user("复".repeat(200))]);
  assert.deepEqual(fields.map(s => [...s].length), [80, 60, 80, 80]);
  assert.deepEqual(agentEvidence({ snippet: "email a@b.net" }, [
    user("secret=actual"), user("keep private"), user("ERROR trace"), user("continue"),
    user("x".repeat(4097)), user("<tool_result>discard</tool_result>"), user("https://localhost/example"),
  ]), ["", "", "", ""]);
  assert.deepEqual(agentEvidence({ title: "Order sync", snippet: "Order sync" }, [
    user("Order sync"), user("Retry order refresh"), user("好的"),
  ]), ["Order sync", "", "", "Retry order refresh"]);

  const { ctx, workspace, session, posts } = fixture(t);
  const repo = path.join(workspace, "P");
  fs.writeFileSync(path.join(workspace, "outside.md"), "Never follow this link");
  fs.symlinkSync(path.join(workspace, "outside.md"), path.join(repo, "README.md"));
  const file = session("allowed", repo, [], "Fix duplicate invoice imports");
  const line = fs.readFileSync(file, "utf8").trim().split("\n").at(-1);
  fs.appendFileSync(file, line + "\n" + line + "\n");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file, old, old);
  const args = { agentReview: true, approved: true };
  const output = await preview(ctx, repo, 1, args);
  assert.equal(output.projects[0].source, "name");
  assert.equal(output.rows.length, 1);
  const choice = { number: 1, destination: "project", project_id: "P" };
  await assert.rejects(start(ctx, output.preview_id, [choice, choice]), /unique/);
  await assert.rejects(start(ctx, output.preview_id, [{ ...choice, source_key: "other" }]), /number/);
  assert.equal(posts.length, 0);
  await start(ctx, output.preview_id, [choice]);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].route, "/imports");
  assert.equal(posts[0].body.sessions[0].source_session_id, "allowed");
  assert.doesNotMatch(JSON.stringify(posts), /invoice|Safe title|Never follow/);
});

test("technical wording cannot mask credentials or opt-outs in a host review", async () => {
  const { privacySignal } = await import("../scripts/history/prescreen.mjs");
  assert.equal(privacySignal("API Key 配置逻辑", true), "technical_term");
  assert.equal(privacySignal("API Key 配置逻辑", false), "privacy_hold");
  for (const secret of ["API Key = fixture", "token：fixture", "密码是 fixture", "密钥: fixture",
    "Bearer abc", "不要共享", "employee@example.com", "access_token = abc"]) {
    assert.equal(privacySignal("API Key 配置逻辑 /Users/ada/test " + secret, true), "privacy_hold");
  }
});

test("short work and research reach the agent but personal paths stay out", async t => {
  const { ctx, workspace, posts, session } = fixture(t);
  const repo = path.join(workspace, "P");
  session("one", repo, [], "Compare vector retrieval papers");
  const two = session("two", repo, [], "Debug migration order");
  const flagged = session("flagged", repo, [], "Local /Users/example/repo");
  for (const file of [two, flagged]) {
    const line = fs.readFileSync(file, "utf8").trim().split("\n").at(-1);
    fs.appendFileSync(file, (line + "\n").repeat(file === flagged ? 2 : 1));
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(file, old, old);
  }
  const result = await preview(ctx, repo, 1, { agentReview: true, approved: true });
  assert.equal(result.rows.length, 2);
  assert.match(JSON.stringify(result.rows), /Compare vector retrieval papers/);
  assert.match(JSON.stringify(result.rows), /Debug migration order/);
  assert.equal(result.omitted.find(r => r.reason === "local_path").numbers.length, 1);
  assert.deepEqual([...result.omitted.flatMap(r => r.numbers), ...result.rows.map(r => r[0])].sort(), [1, 2, 3]);
  assert.doesNotMatch(JSON.stringify(result), /example/);
  assert.deepEqual(posts, []);
});

test("only paths within the matched checkout can pass the host preview filter", async () => {
  const { privacySignal, prescreen } = await import("../scripts/history/prescreen.mjs");
  const { agentEvidence } = await import("../scripts/history/agent-review.mjs");
  const root = "/Users/ada/team";
  const query = "Fix /Users/ada/team/src/render.py in this build";
  assert.equal(privacySignal(query, true, root), "workspace_path");
  assert.equal(privacySignal(query, false, root), "privacy_hold");
  for (const s of [root+"2/notes", root+"/../notes", root+"/.env", root+"/.ssh/id_rsa",
    root+"/keys.pem", root+"/src/app /Users/ada/other/data", "http://localhost:9000"]) {
    assert.equal(privacySignal(s, true, root), "local_path");
  }
  const messages = ["/Users/ada/other/file", query, "check API key configuration"].map(content => ({ role: "user", content }));
  assert.equal(prescreen({}, {fixed:true}, messages, root, null, true).warning, "local_path");
  assert.doesNotMatch(JSON.stringify(agentEvidence({}, messages)), /Users|ada|render\.py/);
});

test("a vague session uses at most two distinct middle questions within the existing budget", async () => {
  const { agentEvidence } = await import("../scripts/history/agent-review.mjs");
  const input = ["看看", "Compare the retrieval baselines", "secret=test", "Compare the retrieval baselines",
    "Validate Wiki selection metrics", "继续", "咋样"].map(content => ({role:"user", content}));
  input.splice(2, 0, { role: "assistant", content: "hidden assistant reply" });
  const parts = agentEvidence({title:"优化"}, input);
  assert.match(parts.join(" "), /retrieval baselines/);
  assert.match(parts.join(" "), /Wiki selection/);
  assert.doesNotMatch(parts.join(" "), /secret|assistant/);
  assert.equal(parts.length, 6);
  const long = agentEvidence({title:"航".repeat(80), snippet:"球".repeat(60)},
    ["试试", "一".repeat(90), "二".repeat(90), "三".repeat(90), "查查"].map(content => ({ role:"user",content })));
  assert.ok([...long.join("")].length <= 300);
  assert.equal(long.filter(Boolean).length, 6);
});

async function invitation(ctx, project = "P") {
  const info = await projectInfo(ctx, project);
  return { agentReview: true, approved: true, project, scope: info.scope };
}

test("the person controls review, and import confirmation covers every selected row", async t => {
  const { ctx, engine, posts } = fixture(t);
  const reject = () => { throw new Error("unexpected choice"); };
  for (const decision of ["cancel", 1, "0", true, "yes", null]) {
    assert.equal((await offerReview(ctx, "P", 5, () => decision)).ok, false);
  }
  await assert.rejects(offerReview(ctx, "P", 5, () => "busy"), /Another choice/);
  await assert.rejects(offerReview(ctx, "P", 5, () => "unavailable"), /private confirmation/);
  const ok = await offerReview(ctx, "P", 5, prompt => {
    assert.match(prompt.question, /Project P/);
    assert.equal(prompt.choices.length, 2);
    return 0;
  });
  assert.equal(ok.ok, true);
  engine.projects[0].anchors = [{ kind: "path", value: "/project" }];
  assert.equal((await offerReview(ctx, "P", 5, () => 0)).ok, true);
  engine.projects[0].access = "viewer";
  await assert.rejects(offerReview(ctx, "P", 5, reject), /write access/);
  const entries = Array.from({ length: 16 }, (_, i) => ({
    host: i === 5 ? "claude-code" : "codex", messages_total: 2, source_key: String(i),
  }));
  const question = importQuestion(ctx, { entries, invitation: { name: "EverAlgo" } },
    entries.filter((_, i) => i !== 12)).question;
  assert.match(question, /#1-5, #7-12, #14-16/);
  assert.match(question, /claude-code #6/);
  assert.doesNotMatch(question, /#13/);
  assert.deepEqual(posts, []);
});

test("the CLI consumes a project review once, only on a verified checkout", async t => {
  const { ctx, workspace, session, posts } = fixture(t);
  const { scope } = await projectInfo(ctx, "P");
  const root = path.join(ctx.dir, "previews");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "grant.json"), JSON.stringify({ stage: "locate",
    host: ctx.host, project: "P", days: 5, scope, fingerprint: ctx.fingerprint, initiator: null }));
  const input = { scope: "grant", project: "P", workspace: path.join(workspace, "P"), days: 5 };
  await assert.rejects(start(ctx, "grant", []), /Preview the project/);
  await assert.rejects(cliPreview(ctx, { ...input, days: 7 }), /does not match/);
  await assert.rejects(cliPreview(ctx, { ...input, workspace }), /Git remote/);
  session("old", input.workspace, [], "Review the merge strategy");
  const result = await cliPreview(ctx, input);
  assert.equal(result.rows.length, 1);
  await assert.rejects(cliPreview(ctx, input), /Confirm review/);
  assert.deepEqual(posts, []);
});

test("project context precedes consent, ranks folder evidence and survives into a scoped README review", async t => {
  const { ctx, workspace, engine, session, posts } = fixture(t);
  const home = path.dirname(workspace);
  const roots = path.join(home, "sources.json");
  fs.writeFileSync(roots, JSON.stringify(ctx.sourceRoots));
  const original = process.env;
  process.env = { PATH: original.PATH, HOME: home, EVEROS_KEY: ctx.config.key, EVEROS_URL: ctx.config.url,
    EVEROS_HISTORY_SOURCES: roots, PLUGIN_DATA: path.join(home, "data") };
  t.after(() => { process.env = original; });
  const web = path.join(workspace, "P"), docs = path.join(workspace, "SEA-payment");
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(web, "README.md"), "Card limits frontend");
  fs.writeFileSync(path.join(docs, "README.md"), "Transfer settlement notes");
  session("bank", web, [], "Handle pending card limits");
  session("spec", docs, [], "Describe the transfer flow");
  // A repository listed as a source only must stay outside verified Git matches.
  const mobile = path.join(workspace, "Q");
  engine.projects.pop();
  engine.projects[0].repository_hints = [
    createHash("sha256").update("git_remote=example.org/team/Q").digest("hex"),
  ];
  session("mobile", mobile, [], "Handle payments on mobile");
  engine.profile = "Digital banking for Southeast Asia";
  engine.wiki = {project_id:"P",pages:[{title:"Cross-border transfers"}]};
  const prompts = [];
  const { run } = projectTool({host:"codex", ask: (_, prompt) => { prompts.push(prompt); return 0; }});
  const call = (action, args={}) => run({project_id:"P",action,...args},{sessionId:"current"});
  const initial = await call("context");
  assert.equal(initial.ok, true, initial.message);
  assert.match(initial.data.background.description, /Digital banking/);
  assert.match(initial.data.background.description, /Cross-border/);
  assert.doesNotMatch(JSON.stringify(initial), /SEA-payment|settlement|Card limits|pending card|scope|candidates/);
  assert.equal((await call("preview",{locations:[1]})).ok, false);
  assert.deepEqual(prompts, []);
  const grant = await call("offer");
  assert.equal(grant.ok, true, grant.message);
  assert.deepEqual(grant.data.background, initial.data.background);
  assert.deepEqual(grant.data.candidates.map(r => [r.label, r.team_git, r.status]), [
    ["P", true, "linked"], ["Q", false, "candidate"], ["SEA-payment", false, "unlinked"],
  ]);
  assert.doesNotMatch(JSON.stringify(grant), /settlement|Card limits|pending card/);
  const result = await call("preview", { locations: [1, 2, 3] });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.data.manual_numbers.length, 2);
  assert.deepEqual(result.data.groups.map(g => g.manual), [false, true, true]);
  assert.match(result.data.projects[0].description,/Digital banking/);
  assert.match(result.data.projects[0].description,/Card limits frontend/);
  assert.match(result.data.projects[0].description,/Transfer settlement notes/);
  assert.equal(globalThis.fetch.mock.calls.filter(c=>String(c.arguments[0]).endsWith("/profile")).length,1);
  assert.equal(prompts.length,2);
  assert.deepEqual(posts,[]);
  // A changed team association invalidates the cached brief before any local offer.
  assert.equal((await call("context")).ok, true);
  engine.projects[0].anchors = [];
  assert.equal((await call("offer")).ok, false);
  assert.equal(prompts.length, 2);
  engine.projects[0].access="viewer";
  assert.equal((await call("context")).ok,false);
});

test("private host interaction binds both choices to one conversation and active identity", async t => {
  const { ctx, workspace, session, posts } = fixture(t);
  const home = path.dirname(workspace);
  const roots = path.join(home, "sources.json");
  fs.writeFileSync(roots, JSON.stringify(ctx.sourceRoots));
  const original = process.env;
  process.env = { PATH: original.PATH, HOME: home, EVEROS_KEY: ctx.config.key, EVEROS_URL: ctx.config.url,
    EVEROS_HISTORY_SOURCES: roots, PLUGIN_DATA: path.join(home, "data") };
  t.after(() => { process.env = original; });
  const dir = path.join(workspace, "P");
  session("now", dir, [], "Current conversation");
  session("old", dir, [], "Review project design");
  const choices = [];
  let answer = () => 0;
  const { run } = projectTool({ host: "codex", ask: (id, prompt) => {
    choices.push(id);
    assert.doesNotMatch(JSON.stringify(prompt), /fixture|\.jsonl/);
    return answer();
  }, launch: () => assert.fail("unconfirmed upload") });
  const call = (action, extra = {}, sessionId = "now") =>
    run({ project_id: "P", action, ...extra }, { requestId: action, sessionId });
  const lookup = { workspace: dir };
  assert.match((await run({ project_id: "P", action: "offer" })).message, /did not identify/);
  assert.match((await call("preview", lookup, "")).message, /did not identify/);
  for (const args of [{ approved: true }, { days: 8 }, { workspace: dir }, { project_id: [] }]) {
    assert.equal((await call("offer", args)).ok, false);
  }
  assert.equal((await call("preview", lookup)).ok, false);
  assert.deepEqual(choices, []);
  answer = () => 1;
  const skip = await call("offer");
  assert.equal(skip.ok, true);
  assert.equal(skip.state, "skipped");
  assert.equal(skip.data, undefined);
  assert.equal((await call("preview", lookup)).ok, false);
  assert.deepEqual(choices.splice(0), ["offer"]);
  answer = () => 0;
  const grant = await call("offer");
  assert.equal(grant.ok, true, grant.message);
  assert.deepEqual(grant.data.repositories, ["example.org/team/P"]);
  assert.equal(grant.data.scope, undefined);
  assert.equal((await call("preview", lookup, "unrelated")).ok, false);
  assert.equal((await call("preview", { ...lookup, project_id: "Q" })).ok, false);
  const result = await call("preview", lookup);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.data.rows.length, 1);
  assert.equal((await call("preview", lookup)).ok, false);
  const input = { preview_id: result.data.preview_id, numbers: [1] };
  assert.equal((await call("import", input, "unrelated")).ok, false);
  assert.equal((await call("import", { ...input, approved: true })).ok, false);
  assert.equal((await call("import", { ...input, numbers: [1, 1] })).ok, false);
  assert.equal((await call("import", { ...input, project_id: "Q" })).ok, false);
  assert.deepEqual(choices, ["offer"]);
  assert.match(result.message, /全部导入/);
  assert.match(result.message, /displayed order/);
  const queued = projectTool({ host: "codex", submit: async () => ({
    id: "new", state: "queued", selected_count: 1, request_id: "local-only",
  }) });
  const accepted = await queued.run({ action: "import", project_id: "P", ...input }, { sessionId: "now" });
  assert.deepEqual(accepted.data, { id: "new", state: "queued", selected_count: 1 });
  assert.match(accepted.message, /background.*Do not poll/);
  const partial = projectTool({host:"codex", submit: async () => ({
    id: "earlier", state: "failed", partial_failure: true,
    upload: {total: 4, completed: 3, failed: 1}, extraction: {completed: 1, pending: 2},
  })});
  const reported = await partial.run({action:"import",project_id:"P",...input}, {sessionId:"now"});
  assert.equal(reported.data.partial_failure, true);
  assert.equal(reported.data.upload.completed, 3);
  assert.equal(reported.data.extraction.pending, 2);
  assert.match(reported.message, /only failed/);
  answer = () => "cancel";
  const cancelled = await call("import", input);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.data, undefined);
  answer = () => { process.env.EVEROS_KEY = "different"; return 0; };
  assert.match((await call("import", input)).message, /changed/);
  assert.deepEqual(choices, ["offer", "import", "import"]);
  assert.deepEqual(posts, []);
});

test("a later turn in a nested repository or an invitation cannot leak into the proposed batch", async t => {
  const { ctx, workspace, session } = fixture(t);
  const repo = path.join(workspace, "P");
  const nested = path.join(repo, "nested");
  execFileSync("git", ["init", "-q", nested]);
  execFileSync("git", ["-C", nested, "remote", "add", "origin", "git@example.org:team/Q.git"]);
  const stamp = new Date(Date.now() - 90000);
  for (const [id, row] of [
    ["mixed", { type: "turn_context", payload: { cwd: nested } }],
    ["setup", { type: "response_item", payload: { type: "message", role: "user",
      content: [{ type: "input_text", text: "Use evr-inv-" + "a".repeat(26) }] } }],
  ]) {
    const file = session(id, repo, [], "Do not offer this session");
    fs.appendFileSync(file, JSON.stringify(row) + "\n");
    fs.utimesSync(file, stamp, stamp);
  }
  const result = await preview(ctx, repo, 5, await invitation(ctx));
  assert.equal(result.rows.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /Do not offer|evr-inv-/);
});

test("a subset of a displayed batch preserves nonconsecutive preview numbers through registration", async t => {
  const { ctx, workspace, posts, session } = fixture(t);
  const checkout = path.join(workspace, "P");
  for (let i = 1; i <= 9; i++) session("example-" + i, checkout, [], "Review project component " + i);
  const result = await preview(ctx, checkout, 5, await invitation(ctx));
  const { entries } = JSON.parse(fs.readFileSync(path.join(ctx.dir, "previews", result.preview_id + ".json"), "utf8"));
  const numbers = [2, 5, 7];
  const choices = numbers.map(number => ({ number, destination: "project", project_id: "P" }));
  const submitted = await start(ctx, result.preview_id, choices, {
    project: "P", ask: async ({ question }) => {
      assert.match(question, /codex #2, #5, #7/);
      assert.equal(posts.length, 0);
      return 0;
    },
  });
  assert.equal(submitted.selected_count, 3);
  assert.deepEqual(posts.map(p => p.route), ["/imports"]);
  assert.deepEqual(posts[0].body.sessions.map(item => item.source_session_id), numbers.map(n => entries[n - 1].id));
});

test("invited project review never exposes another repository or the initiating conversation", async t => {
  const { ctx, workspace, posts, session, engine } = fixture(t);
  const checkout = path.join(workspace, "P");
  const other = path.join(checkout, "nested");
  execFileSync("git", ["init", "-q", other]);
  execFileSync("git", ["-C", other, "remote", "add", "origin", "git@example.org:team/Q.git"]);
  engine.projects[1].name = engine.projects[0].name;
  engine.projects[0].anchors[0].value = "https://login:password@example.org/team/P.git";
  const info = await projectInfo(ctx, "P");
  assert.deepEqual(info.repositories, ["example.org/team/P"]);
  assert.doesNotMatch(JSON.stringify(info), /login|password|\/Users\//);
  const opts = await invitation(ctx);
  ctx.currentSession = "current-invitation";
  session("current-invitation", checkout, [], "invitation conversation");
  session("kept", checkout, [], "Implement vector search");
  session("different", other, [], "cross-project-private");
  session("conflict", checkout, [["edit", { file_path: path.join(other, "one") }]], "unsafe-edit");
  session("held", checkout, [], "do not share");
  session("unrelated", workspace, [], "outside-project");
  await assert.rejects(preview(ctx, workspace, 5, opts), /Git remote/);
  await assert.rejects(preview(ctx, other, 5, opts), /Git remote/);
  const result = await preview(ctx, checkout, 5, opts);
  assert.deepEqual(result.projects.map(p => p.id), ["P"]);
  assert.equal(result.rows.length, 1);
  assert.match(JSON.stringify(result), /Implement vector search/);
  const data = fs.readFileSync(path.join(ctx.dir, "previews", result.preview_id + ".json"), "utf8");
  assert.doesNotMatch(JSON.stringify(result) + data, /current-invitation|cross-project-private|different|unsafe-edit|held|unrelated|outside-project|do not share/);
  assert.ok(!globalThis.fetch.mock.calls.some(({ arguments: [url] }) => /sessions\/different|projects\/Q\/profile/.test(url)));
  await assert.rejects(reviewPlan(ctx, { preview: result.preview_id, project: "Q" }), /current assistant/);
  for (const choice of [{ destination: "personal" }, { destination: "project", project_id: "Q" }]) {
    await assert.rejects(start(ctx, result.preview_id, [{ number: 1, ...choice }]), /invited project/);
  }
  assert.equal((await start(ctx, result.preview_id, [])).state, "empty");
  assert.deepEqual(posts, []);
  const selected = [{ number: 1, destination: "project", project_id: "P" }];
  await assert.rejects(start(ctx, result.preview_id, selected), /must confirm/);
  const cancelled = await start(ctx, result.preview_id, selected, { ask: () => "cancel" });
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(posts, []);
  await start(ctx, result.preview_id, selected, { ask: () => 0 });
  assert.deepEqual(posts.map(p => p.route), ["/imports"]);
  const digest = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const owner = digest([ctx.config.url, null, "ada"]);
  const file = path.join(ctx.dir,"reminders",digest([owner,"codex","P"]),result.preview_id+".json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file,"utf8")), {id:"batch"});
  const task = path.join(ctx.dir,"tasks",result.preview_id+".json");
  const before = fs.readFileSync(task,"utf8");
  engine.imports = [{id:"batch",request_id:result.preview_id, resume_available:false,
    sessions: posts[0].body.sessions}];
  await assert.rejects(resume(ctx,"batch"),/progress/);
  engine.imports[0].resume_available = true;
  engine.projects[0].access = "viewer";
  await assert.rejects(resume(ctx,"batch"),/write access/);
  assert.equal(fs.readFileSync(task,"utf8"),before);
  engine.projects[0].access = "member";
  assert.equal((await resume(ctx,"batch")).state,"queued");
  assert.equal(JSON.parse(fs.readFileSync(task,"utf8")).retry,true);
  assert.equal(posts.length,1);
  assert.deepEqual(posts[0].body.sessions.map(s => [s.project_id, s.source_session_id]), [["P", "kept"]]);
});

test("invalid invitation scope, missing consent and wrong target fail without reading history", async t => {
  const { workspace, ctx, posts, engine } = fixture(t);
  for (const id of [undefined, "", null, 5, "a/b", "a\n", "a".repeat(65)]) {
    await assert.rejects(projectInfo(ctx, id), /project ID/);
  }
  const opts = { agentReview: true, approved: true, project: "P" };
  for (const scope of [undefined, "invalid", 42, "a".repeat(65)]) {
    await assert.rejects(preview(ctx, workspace, 5, { ...opts, scope }), /scope/);
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const approved = await invitation(ctx);
  await assert.rejects(preview(ctx, workspace, 5, { ...approved, approved: false }), /approval/);
  await assert.rejects(preview(ctx, workspace, 5, { ...approved, project: "Q" }), /changed/);
  await assert.rejects(preview({ ...ctx, host: "claude-code" }, workspace, 5, approved), /changed/);
  engine.projects[0].access = "viewer";
  await assert.rejects(projectInfo(ctx, "P"), /write access/);
  engine.projects[0].access = "member";
  engine.projects[0].archived_at = new Date().toISOString();
  await assert.rejects(projectInfo(ctx, "P"), /write access/);
  assert.ok(!fs.existsSync(path.join(ctx.dir, "previews")));
  assert.deepEqual(posts, []);
});

test("a path-only project, even when chosen by the user, cannot drive a Git recommendation", async t => {
  const { workspace, ctx, engine, posts } = fixture(t);
  const checkout = path.join(workspace, "P");
  engine.projects[0].anchors = [{kind: "path", value: checkout}];
  const info = await projectInfo(ctx, "P");
  assert.equal(info.has_git_remote, false);
  assert.deepEqual(info.repositories, []);
  await assert.rejects(preview(ctx, checkout, 5, await invitation(ctx)), /Git remote/);
  engine.projects[0].anchors.push({ kind: "git_remote", value: "example.org/team/P" });
  engine.projects[1].anchors = [{ kind: "path", value: checkout }];
  await assert.rejects(preview(ctx, checkout, 5, await invitation(ctx)), /Git remote/);
  assert.deepEqual(posts, []);
});

test("an invitation preview cannot outlive membership, project evidence, content or session ownership", async t => {
  const { workspace, ctx, engine, session, posts } = fixture(t);
  const checkout = path.join(workspace, "P");
  const file = session("old", checkout, [], "Review vector retrieval");
  const result = await preview(ctx, checkout, 5, await invitation(ctx));
  const commit = () => start(ctx, result.preview_id, [{ number: 1, destination: "project", project_id: "P" }], { ask: () => 0 });
  engine.projects[0].access = "viewer";
  await assert.rejects(commit(), /write access/);
  engine.projects[0].access = "member";
  engine.bound = true;
  await assert.rejects(commit(), /destination changed/);
  engine.bound = false;
  execFileSync("git", ["-C", checkout, "remote", "set-url", "origin", "git@example.org:team/Q.git"]);
  await assert.rejects(commit(), /Git remote/);
  execFileSync("git", ["-C", checkout, "remote", "set-url", "origin", "git@example.org:team/P.git"]);
  fs.appendFileSync(file, "\n");
  await assert.rejects(commit(), /changed/);
  assert.deepEqual(posts, []);
  assert.ok(!fs.existsSync(path.join(ctx.dir, "tasks")));
});

test("invitation import requires team Git even with local links and stops on a competing local project", async t => {
  const { projectWorkspace } = await import("../scripts/history/project-scope.mjs");
  const { createClient } = await import("../codex/hooks/scripts/lib/memory-api.js");
  const { linkSnapshot } = await import("../codex/hooks/scripts/lib/local-links.js");
  const { localLinks, localFolder } = await import("../codex/hooks/scripts/lib/git.js");
  const { ctx, engine, workspace, posts } = fixture(t);
  ctx.config.linkDir = path.join(ctx.dir, "links");
  const client = createClient(ctx.config);
  const me = await client.identity();
  const { owner } = linkSnapshot(client, me);
  const git = path.join(workspace, "P");
  const local = { ...localFolder(git), git: true, children: false,
    origin: createHash("sha256").update("git_remote=example.org/team/P").digest("hex") };
  const { scope } = await projectInfo(ctx, "P");
  const lookup = () => projectWorkspace(ctx, me, client, "P", scope, git);
  assert.equal((await lookup()).projects[0].id, "P");
  const conflict = [{ ...local, project: "Q" }];
  assert.equal(localLinks(ctx.config.linkDir, owner, { before: [], after: conflict }), true);
  await assert.rejects(lookup, /Git remote/);
  const same = [{ ...local, project: "P" }];
  assert.equal(localLinks(ctx.config.linkDir, owner, { before: conflict, after: same }), true);
  assert.equal((await lookup()).projects[0].id, "P");
  engine.projects[0].anchors = [];
  const changed = await projectInfo(ctx, "P");
  await assert.rejects(projectWorkspace(ctx, me, client, "P", changed.scope, git), /Git remote/);
  assert.deepEqual(posts, []);
});

test("joint invitation review de-duplicates two team checkouts and requires a personal choice for docs", async t => {
  const { workspace, ctx, engine, session, posts } = fixture(t);
  const web = path.join(workspace, "P"), api = path.join(workspace, "Q");
  const docs = path.join(workspace, "docs");
  fs.mkdirSync(docs);
  engine.projects[0].anchors.push(...engine.projects.pop().anchors);
  session("both", web, [["exec_command",{workdir:api}]], "Compare both project APIs");
  session("notes", docs, [], "Review the requirements for this release");
  session("mixed", web, [["exec_command",{workdir:docs}]], "Document the release");
  session("escape", web, [["exec_command",{workdir:workspace}]], "Explore another project");
  const params = await invitation(ctx);
  const selection = [web,api,docs];
  const packet = await preview(ctx, selection, 5, {...params, askRoots:async()=>0});
  assert.equal(packet.rows.length,3);
  assert.equal(packet.manual_numbers.length,2);
  assert.equal(new Set(packet.rows.map(row=>row[0])).size,3);
  const choices = packet.manual_numbers.map(number=>({number,destination:"project",project_id:"P"}));
  const skipped = await start(ctx,packet.preview_id,choices,{project:"P",ask:async()=>1});
  assert.ok(["empty","cancelled"].includes(skipped.state));
  assert.ok(!posts.some(r=>r.route==="/imports"));
  // Skip one manual row. The selected count must come from the registered
  // batch, not from the proposal and not from a status poll.
  const answers = [1, 0, 0];
  const registered = await start(ctx, packet.preview_id, choices, {
    project: "P", ask: async () => answers.shift(),
  });
  assert.deepEqual(answers, []);
  assert.equal(registered.selected_count, 1);
  assert.equal(posts.find(p => p.route === "/imports").body.sessions.length, 1);
});

test("declined directory confirmation cannot read recent conversations", async t => {
  const { workspace,ctx,session }=fixture(t);
  const docs=path.join(workspace,"docs");
  fs.mkdirSync(docs);
  session("unselected",docs,[],"Write requirements");
  const result=await preview(ctx,[docs],5,{...await invitation(ctx),askRoots:async()=>1});
  assert.equal(result.state,"skipped");
  assert.equal(result.rows,undefined);
});

test("project preview separates existing imports across pages without reviewing their messages", async t => {
  const {workspace,ctx,engine,session,posts} = fixture(t);
  const web = path.join(workspace, "P");
  const source = id => createHash("sha256").update("codex:" + id).digest("hex");
  const names = ["active", "interrupted", "failed", "done", "private", "fresh"];
  for (const id of names) session(id, web, [], "Payment design for " + id);
  engine.imports = names.slice(0,-1).map((id,i) => ({
    id: "batch-" + id, state: ["uploading","offline","failed","failed","uploading"][i],
    sessions: [{ host: "codex", source_key: source(id), session_id: id,
      project_id: id === "private" ? null : "P", destination: id === "private" ? "personal" : "project",
      upload_state: id === "done" ? "uploaded" : id === "failed" ? "failed" : "pending",
      extraction_state: "pending" }],
  }));
  const packet = await preview(ctx,[web],5,{...await invitation(ctx),askRoots:()=>0});
  assert.equal(packet.rows.length,1);
  assert.match(JSON.stringify(packet.rows),/Payment design for fresh/);
  assert.doesNotMatch(JSON.stringify(packet), /batch-private|Payment design for (active|interrupted|failed|done|private)/);
  assert.deepEqual(packet.previous_imports.map(b=>[b.id,b.action,b.count]), [
    ["batch-active","status",1],["batch-interrupted","resume",1],["batch-failed","resume",1],
  ]);
  assert.equal(packet.skipped.existing,5);
  assert.deepEqual(posts,[]);
});

test("foreground desktop passes partial failure through the actual worker", async t => {
  const {ctx,workspace,engine} = fixture(t);
  const original = process.env;
  process.env = {PATH: original.PATH, HOME:path.dirname(workspace), PLUGIN_DATA:ctx.dir,
    EVEROS_KEY:ctx.config.key, EVEROS_URL:ctx.config.url};
  t.after(()=>{process.env = original;});
  const {createProjectHistory} = await import("../adapters/hosts/history/worker.mjs");
  const {taskContext,atomicJson,manifestPath,hash} = await import("../scripts/history/tasks.mjs");
  const host="workbuddy";
  const context=taskContext(host);
  const entries = [{source_key:"s",project_id:"P",destination:"project",reviewed:true,prescreen:{model_eligible:true,reason:"git_remote"}}];
  const prepared = {host,fingerprint:context.fingerprint,entries,id:"req",
    invitation:{project:"P",initiator:hash("current")}};
  atomicJson(manifestPath(context,"previews","req"), prepared);
  atomicJson(manifestPath(context,"tasks","req"), {...prepared,request_id:"req",batch_id:"batch",
    state:"uploaded",choices_digest:hash([{source_key:"s",destination:"project", project_id:"P"}])});
  engine.imports = [{id:"batch", request_id:"req",state:"failed",partial_failure:true,
    upload:{completed:1,total:2,failed:1},extraction:{completed:1,total:1}}];
  const reply = await createProjectHistory({host}).run({action:"import", project_id:"P",
    preview_id:"req",numbers:[1]},{sessionId:"current"});
  assert.equal(reply.data?.partial_failure,true,reply.message);
});

test("the project tool allows natural batch replies and discourages unsolicited polling", async () => {
  const { projectTool } = await import("../adapters/hosts/interaction/project-interaction.mjs");
  const { tool } = projectTool({ host:"codex" });
  assert.match(tool.description, /never require.*retype/i);
  assert.match(tool.description, /do not poll/i);
});

test("Codex rechecks write access after an in-chat reply, before discovery and import", async t => {
  const { createChatReview } = await import("../codex/hooks/scripts/lib/chat-review.js");
  const { rememberPrompt } = await import("../codex/hooks/scripts/lib/state.js");
  const { ctx, workspace, session, engine, posts } = fixture(t);
  const home = path.dirname(workspace);
  const roots = path.join(home, "sources.json");
  fs.writeFileSync(roots, JSON.stringify(ctx.sourceRoots));
  const original = process.env;
  process.env = { PATH: original.PATH, HOME: home, EVEROS_KEY: ctx.config.key, EVEROS_URL: ctx.config.url,
    EVEROS_HISTORY_SOURCES: roots, PLUGIN_DATA: ctx.config.dataDir };
  t.after(() => { process.env = original; });
  const cwd = path.join(workspace, "P");
  session("earlier", cwd, [], "Review project design");
  const review = createChatReview();
  const { run } = projectTool({ host: "codex", launch: () => assert.fail("no upload after revocation") });
  let index = 0;
  async function call(request, input) {
    const args = { project_id: "P", ...request };
    const turn = "turn" + index++;
    if (input) rememberPrompt(ctx.config.dataDir, "user", turn, input);
    const result = await review({ session: "user", config: ctx.config, turn, name: "everos_project_history", args, cwd },
      async askPerson => {
        const answer = await run(args, { sessionId: "user", askPerson });
        return { ok: answer.ok, text: JSON.stringify(answer) };
      });
    return JSON.parse(result.text);
  }
  const offer = { action:"offer" };
  const first = await call(offer);
  assert.equal(first.status, "awaiting_user_reply");
  assert.equal(first.data, undefined);
  engine.projects[0].access = "viewer";
  assert.equal((await call(offer,first.reply.zh)).ok, false);
  assert.deepEqual(posts, []);
  engine.projects[0].access = "member";
  const second = await call(offer);
  assert.equal((await call(offer,second.reply.zh)).ok, true);
  const reviewRoots = { action:"preview", locations:[1] };
  const location = await call(reviewRoots);
  const preview = await call(reviewRoots,location.reply.en);
  assert.equal(preview.data.rows.length, 1);
  const select = { action:"import", preview_id:preview.data.preview_id, numbers:[1] };
  const upload = await call(select);
  assert.match(upload.reply.en, /^Upload /);
  engine.projects[0].access = "viewer";
  assert.equal((await call(select,upload.reply.en)).ok, false);
  assert.deepEqual(posts, []);
});
