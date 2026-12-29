import assert from "node:assert/strict";
import test from "node:test";
import { sandbox } from "./helpers/run-hook.js";
import { loadConfig } from "../hooks/scripts/lib/config.js";
import { rememberPrompt } from "../hooks/scripts/lib/state.js";
import { createChatReview } from "../hooks/scripts/lib/chat-review.js";

function setup() {
  const box = sandbox({ url: "http://localhost:7890", key: "local-test-only" });
  const config = loadConfig(box.env);
  const review = createChatReview();
  const options = { config, session: "thread", turn: "first", name: "everos_project_history",
    args: { action: "import", project_id: "demo", numbers: [1], preview_id: "preview" }, cwd: box.home };
  const calls = [];
  const run = async ask => {
    for (const label of ["Select conversation", "Import history"]) {
      const choice = await ask({ question: label, label, choices: ["Confirm","Cancel"] });
      if (choice !== 0) return { ok: false, text: choice };
      calls.push(label);
    }
    return { ok: true, text: "registered" };
  };
  const send = (turn, text, extra = {}) => {
    if (text) rememberPrompt(config.dataDir, options.session, turn, text);
    return review({ ...options, turn, ...extra }, run);
  };
  return { send, calls, config, options };
}

test("Codex waits for a new user turn per decision, binds the exact selection and never replays", async () => {
  const { send, calls } = setup();
  const initial = await send("first");
  const question = JSON.parse(initial.text);
  assert.equal(question.status, "awaiting_user_reply");
  assert.deepEqual(await send("first", question.reply.en), initial);
  assert.deepEqual(calls, []);
  const batch = JSON.parse((await send("second", question.reply.zh)).text);
  assert.notEqual(batch.reply.zh, question.reply.zh);
  assert.deepEqual(calls, ["Select conversation"]);
  assert.equal((await send("third",batch.reply.en)).text, "registered");
  assert.deepEqual(calls, ["Select conversation", "Import history"]);
  assert.equal(JSON.parse((await send("third")).text).status, "awaiting_user_reply");
});

test("Codex refuses stale or unrelated answers, changed identity, target, selection or directory", async () => {
  for (const variant of ["deny", "quoted", "account", "project", "numbers", "cwd","no hook"]) {
    const { send, calls, config, options } = setup();
    const { reply } = JSON.parse((await send("first")).text);
    const changes = {
      account:{config:{...config, subject:"other"}}, project:{args:{...options.args, project_id:"other"}},
      numbers:{args:{...options.args,numbers:[2]}}, cwd:{cwd:"/other"},
    };
    const answer = {deny:"取消", quoted:"Example: "+reply.en, "no hook":""}[variant] ?? reply.en;
    await send("second", answer, changes[variant]);
    await send("third",reply.en);
    assert.deepEqual(calls, [], variant);
  }
});

test("a different thread cannot consume the pending question, and the timer expires it", async t => {
  t.mock.timers.enable({apis:["setTimeout","Date"], now:100});
  const { send, calls } = setup();
  const q = JSON.parse((await send("first")).text);
  const other = JSON.parse((await send("second",q.reply.zh,{session:"other"})).text);
  assert.notEqual(q.reply.zh,other.reply.zh);
  t.mock.timers.tick(301000);
  await new Promise(resolve => setImmediate(resolve));
  const fresh = JSON.parse((await send("third",q.reply.zh)).text);
  assert.notEqual(fresh.reply.zh,q.reply.zh);
  assert.deepEqual(calls,[]);
});

test("Codex hook location follows the installed marketplace, with no search across profiles", async () => {
  const {hookDirectory} = await import("../hooks/scripts/lib/chat-review.js");
  const {join} = await import("node:path");
  const root = join("tmp","custom-home");
  assert.equal(hookDirectory("fallback",root,join(root,"plugins/cache/everos2/everos/2.0.0-dev.11")),
    join(root,"plugins/data/everos-everos2"));
  assert.equal(hookDirectory("fallback",root,join(root,"plugins/cache/other/other/1")), "fallback");
  assert.equal(hookDirectory("fallback",root,"another-profile/plugins/cache/everos2/everos/1"), "fallback");
});
