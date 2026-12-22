/** Retry only a verified failed extraction, without replaying the conversation. */
import { deadline } from "#everos/memory-client";
import { sessionIdFor } from "#everos/session-store";
import { localState } from "./transfer.mjs";

function identity(item, config) {
  const { state, blocked } = localState(item, config);
  if (blocked || !state.hasEngineTurns || state.wrote) return null;
  return { id: state.engineSessionId || sessionIdFor(item.id), generation: state.privacyGen };
}

export async function inspect(client, item, config, subject) {
  const current = identity(item, config);
  if (!current) return { skipped: "no closed local upload for this connection" };
  const s = await client.getSession(current.id, deadline(10000));
  if (s.id !== current.id || s.subject_id !== subject || s.project_id !== null ||
      s.members_listed || s.agent?.name !== item.host || !s.writable) {
    return { skipped: "not this host's personal session" };
  }
  if (!s.closed_at || !s.task_id || !(s.extraction?.pending > 0)) {
    return { skipped: "open or no pending extraction" };
  }
  // Normal end replays always name the original task, even after a retry.
  let id = s.task_id;
  const seen = new Set();
  while (!seen.has(id)) {
    seen.add(id);
    const task = await client.getTask(id, deadline(10000));
    if (task.id !== id || task.op !== "memory.extract" || (task.state !== "done" && task.state !== "dead")) {
      return { skipped: "no failed end to retry" };
    }
    if (task.next_task) {
      id = task.next_task;
      continue;
    }
    if (task.state !== "dead") return { skipped: "no failed end to retry" };
    return { item, ...current, task: id, chain: seen, pending: s.extraction.pending };
  }
  return { skipped: "invalid task chain" };
}

export async function submitRetry(client, target, config) {
  const { item, id, task, generation } = target;
  const current = identity(item, config);
  if (current?.id !== id || current.generation !== generation) throw new Error("Session changed after preview.");
  const result = await client.add({
    session_id: id, messages: [], end_of_session: false, retry_extraction_task_id: task,
  }, deadline(10000));
  // Older engines may ignore the field and return the original end ID.
  if (result.session_id !== id || !result.task_id || target.chain.has(result.task_id)) {
    throw new Error("The engine did not confirm a retry. Check the engine version.");
  }
  return result.task_id;
}
