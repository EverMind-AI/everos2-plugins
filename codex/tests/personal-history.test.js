// Capture and explicit history sync filter command prompts in both host transcripts.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers/personal.js";
import { readAllMessages, readTurn, toEverosMessages } from "../hooks/scripts/lib/transcript.js";
import { AGENT_NAME } from "../hooks/scripts/lib/constants.js";

test("personal and sync --personal never become captured or backfilled user messages", async (t) => {
  const s = await setup(t);
  const commands = ["/everos:personal", "$everos:personal", "everos personal", "/everos:sync --personal", "$everos:sync --personal", "everos sync --personal"];
  for (const [i, command] of commands.entries()) {
    const turn = `control-${i}`;
    s.history.append(turn, "user", `${command}\n<environment_context>cwd=/project</environment_context>`);
    const entries = await readTurn(s.history.file, turn, { attempts: 1 });
    for (const userPrompt of [undefined, command]) {
      const messages = toEverosMessages(entries, { userId: "alice", agentId: AGENT_NAME, userPrompt });
      assert.deepEqual(messages, [], `${command}: prompt cache ${Boolean(userPrompt)}`);
    }
  }
  s.history.turn("real");
  for (const prompts of [undefined, { "control-1": "$everos:personal", "control-4": "$everos:sync --personal" }]) {
    const all = await readAllMessages(s.history.file, { userId: "alice", agentId: AGENT_NAME, prompts });
    assert.deepEqual(all.map((m) => m.content), ["question real", "answer real"]);
  }
  const result = await s.ask("everos sync --personal", { transcript_path: s.history.file });
  assert.match(result.stop, /synced 2 of 2.*personal memory/);
  assert.deepEqual(s.engine.sessions.get("s1").turns.map((m) => m.content), ["question real", "answer real"]);
});

test("a refused destination command does not even update the transcript cache", async (t) => {
  const s = await setup(t);
  await s.ask("everos personal");
  const before = s.state();
  const result = await s.ask("everos sync P", { transcript_path: s.history.file, turn_id: "command" });
  assert.match(result.stop, /locked to personal/);
  assert.deepEqual(s.state(), before);
});
