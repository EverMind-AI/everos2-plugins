/** Retry only the inspected end task. Never open, seal, upload or change local state. */
import { createClient, deadline, describeError } from "../../claude-code/hooks/scripts/lib/everos.js";
import { sessionIdFor } from "../../claude-code/hooks/scripts/lib/state.js";
import { printable } from "./catalog.mjs";
import { localState, verifyDestination } from "./transfer.mjs";

function identity(item, config) {
  const { state, blocked } = localState(item, config);
  if (blocked || !state.hasEngineTurns || state.wrote) return null;
  return { id: state.engineSessionId || sessionIdFor(item.id), generation: state.privacyGen };
}

async function inspect(client, item, config, subject) {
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

export async function retrySelected(items, config, rl) {
  const me = await verifyDestination(config);
  const client = createClient({
    ...config,
    fetchImpl: (url, options) => fetch(url, { ...options, redirect: "error" }),
  });
  const targets = [];
  let failed = 0;
  for (const item of items) {
    try {
      const target = await inspect(client, item, config, me.subject.id);
      if (target.skipped) {
        console.log(item.key, "SKIP", target.skipped);
      } else {
        targets.push(target);
        console.log(item.key, target.pending, "pending messages");
      }
    } catch (error) {
      console.error(item.key, "FAILED", printable(describeError(error)));
      failed++;
    }
  }
  if (failed) process.exitCode = 1;
  if (!targets.length) return console.log("No extraction retries to submit.");
  console.log(targets.length, "session(s) to retry. No history will be uploaded. Model usage may incur costs.");
  if (rl && !/^y(es)?$/i.test((await rl.question("Retry extraction? [y/N] ")).trim())) {
    return console.log("Cancelled.");
  }
  let submitted = 0;
  for (const target of targets) {
    const { item, id, task, generation } = target;
    try {
      const current = identity(item, config);
      if (current?.id !== id || current.generation !== generation) throw new Error("Session changed after preview.");
      const result = await client.add({
        session_id: id, messages: [], end_of_session: false, retry_extraction_task_id: task,
      }, deadline(10000));
      // Older engines may ignore the field and return the original end ID.
      if (result.session_id !== id || !result.task_id || target.chain.has(result.task_id)) {
        throw new Error("The engine did not confirm a retry. Check the engine version.");
      }
      console.log(item.key, "retry task", printable(result.task_id));
      submitted++;
    } catch (error) {
      console.error(item.key, "FAILED", printable(describeError(error)));
      failed++;
    }
  }
  console.log("Submitted", submitted, "| skipped", items.length - submitted - failed, "| failed", failed);
  if (failed) process.exitCode = 1;
}
