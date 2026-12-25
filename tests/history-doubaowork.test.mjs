// Native local files must be attributable to a single authorized workspace.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../claude-code/tests/helpers/run-hook.js";
import { sessionFolder } from "../doubaowork/hooks/scripts/lib/trajectory.mjs";
import { discover } from "../scripts/history/catalog.mjs";
import { localState, readSnapshot } from "../scripts/history/transfer.mjs";
import { adapters } from "../scripts/history/adapters.mjs";

function fixture() {
  const home = fs.realpathSync(tempDir());
  const root = path.join(home, "profile");
  const cwd = path.join(home, "check out");
  fs.mkdirSync(cwd);
  const log = path.join(root, "sdk_storage/log/saman_frontend_2026.1222.0.log");
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const link = (id, workspace = cwd) => {
    const extra = JSON.stringify({agent_task_param: JSON.stringify({runtime_type:2, workspace})});
    const conversation_info = JSON.stringify({ conversation_id:id, extra });
    const obj = {message:"Cmd: ConversationAdd",meta:{ conversation_id:id, conversation_info }};
    fs.appendFileSync(log, '[office-api-logger] "[logifier-report]: ' + JSON.stringify(obj) + '", source:  (0)\n');
  };
  const write = (id, text = "Build this target") => {
    const dir = path.join(root, sessionFolder, id, "agents/m_live/system");
    fs.mkdirSync(dir, {recursive:true});
    const entry = "## [2026-12-22T08:15:01.412367998Z] Request\n" + text;
    fs.writeFileSync(path.join(dir, "assignment.md"),
      "# Assignment\n- Agent ID: m_live\n- Role: main\n- Assigned by: user\n\n" + entry);
    const file = path.join(dir, "trajectory.jsonl");
    fs.writeFileSync(file, JSON.stringify({role:"assistant",content:"Built successfully."}) + "\n");
    return file;
  };
  const list = async () => (await discover(cwd, ["doubaowork"], { sourceRoots:{ doubaowork:root },recent:true })).items;
  const read = item => readSnapshot(item, cwd, adapters.doubaowork.transcript);
  return { home, link, write, list, read };
}

test("native history excludes missing/conflicting bindings, symlinks, private and ambiguous sessions", async () => {
  const { home, link, write, list, read } = fixture();
  const file = write("101");
  link("101");
  const metadata = await discover(null, ["doubaowork"], {
    sourceRoots: { doubaowork: path.join(home, "profile") }, locationsSince: Date.now() - 86400000,
  });
  assert.deepEqual(metadata.locations, [{ directory: path.join(home, "check out"), keys: ["doubaowork:dbw-101"] }]);
  write("102", "everos off"); link("102");
  write("103"); link("103", home);
  write("104"); link("104"); link("104", home);
  write("105");
  write("106", "One\n## [2026-12-22T08:15:03Z] Request\nTwo"); link("106");
  fs.writeFileSync(write("107"), "invalid JSON"); link("107");
  const file2 = write("108"); link("108");
  fs.unlinkSync(file2); fs.symlinkSync(file, file2);
  const items = await list();
  assert.deepEqual(items.map(row => row.id), ["dbw-101"]);
  const scan = await read(items[0]);
  const rows = adapters.doubaowork.transcript.scanToTaggedMessages(scan, {userId:"alice",agentId:"doubaowork"});
  assert.deepEqual(rows.map(r => r.message.content), ["Build this target", "Built successfully."]);
  fs.appendFileSync(file, "\n");
  await assert.rejects(read(items[0]), /changed/);
  const [again] = await list();
  link("101", home);
  await assert.rejects(read(again), /workspace changed/);
});

test("a missing final reply is disclosed and no synthetic reply is added", async () => {
  const { link, write, list, read } = fixture();
  const file = write("401");
  link("401");
  const rows = [
    {role:"assistant",tool_calls:[{type:"function",id:"id",function:{name:"Bash",arguments:{command:"pwd"}}}]},
    {role:"tool",tool_call_id:"id",content:"repo"},
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  const [item] = await list();
  assert.match(item.partial, /Final reply missing/);
  const scan = await read(item);
  const tagged = adapters.doubaowork.transcript.scanToTaggedMessages(scan, {userId:"alice",agentId:"doubaowork"});
  assert.deepEqual(tagged.map(t => t.message.role), ["user","assistant","tool"]);
});

test("a pre-existing live turn cannot be replayed with invented message IDs", t => {
  const home = tempDir();
  const dir = path.join(home, "doubaowork", "state");
  const previous = process.env.EVEROS_SYNC_STATE_DIR;
  process.env.EVEROS_SYNC_STATE_DIR = home;
  t.after(() => {
    if (previous === undefined) delete process.env.EVEROS_SYNC_STATE_DIR;
    else process.env.EVEROS_SYNC_STATE_DIR = previous;
  });
  fs.mkdirSync(dir, {recursive:true});
  const item = {host:"doubaowork",id:"dbw-99200477"};
  const inspect = () => localState(item, {assistant:"doubaowork"}, {allowProject:true});
  assert.equal(inspect().blocked, undefined);
  fs.writeFileSync(path.join(dir, item.id + ".json"),
    JSON.stringify({upload:true,turnAuth:{abc:{privacyGen:0}}}));
  assert.match(inspect().blocked, /already handled by a live hook/);
  fs.writeFileSync(path.join(dir, item.id + ".json"),
    JSON.stringify({upload:true, destination:"auto", hasEngineTurns:true}));
  assert.match(inspect().blocked, /already handled by a live hook/);
});

test("offline history distinguishes project questions from connector setup", async () => {
  const { link, write, list, read } = fixture();
  const question = "用 EverOS 连接器查一下项目的交接记录";
  write("502", question); link("502");
  write("503", "请帮我配置 EverOS 连接器"); link("503");
  const entries = await list();
  assert.deepEqual(entries.map(item => item.id), ["dbw-502"]);
  const scan = await read(entries[0]);
  const tagged = adapters.doubaowork.transcript.scanToTaggedMessages(scan, { userId: "alice", agentId: "doubaowork" });
  assert.equal(tagged[0].message.content, question);
});
