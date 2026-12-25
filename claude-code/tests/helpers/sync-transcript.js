import fs from "node:fs";
import path from "node:path";
import { AGENT_NAME } from "../../hooks/scripts/lib/constants.js";

/** The two host formats, with stable ids and timestamps shared by capture and sync. */
export function transcript(dir) {
  const file = path.join(dir, "sync-history.jsonl");
  fs.writeFileSync(file, "");
  let ordinal = 0;
  function append(turn, role, content, suffix = role) {
    const id = `${turn}-${suffix}`;
    const timestamp = new Date(Date.UTC(2026, 11, 8) + ordinal++ * 1000).toISOString();
    const entry = AGENT_NAME === "codex"
      ? { timestamp, ordinal, type: "response_item", payload: {
        type: "message", id, role, content,
        internal_chat_message_metadata_passthrough: { turn_id: turn },
      } }
      : { timestamp, type: role, uuid: id, promptId: turn,
        ...(role === "user" ? { promptSource: "typed" } : { requestId: id }),
        message: { role, content } };
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  }
  return {
    file, append,
    turn(id) { append(id, "user", `question ${id}`); append(id, "assistant", `answer ${id}`); },
  };
}
