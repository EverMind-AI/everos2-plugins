import { historyClient } from "#everos/history-api";
/** Retry only the inspected end task. Never open, seal, upload or change local state. */
import { describeError } from "#everos/memory-client";
import { inspect, submitRetry } from "../../../core/history/import/retry.mjs";
import { printable } from "./catalog.mjs";
import { verifyDestination } from "../../../core/history/import/transfer.mjs";

export async function retrySelected(items, config, rl) {
  const me = await verifyDestination(config);
  const client = historyClient(config);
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
    const { item } = target;
    try {
      const taskId = await submitRetry(client, target, config);
      console.log(item.key, "retry task", printable(taskId));
      submitted++;
    } catch (error) {
      console.error(item.key, "FAILED", printable(describeError(error)));
      failed++;
    }
  }
  console.log("Submitted", submitted, "| skipped", items.length - submitted - failed, "| failed", failed);
  if (failed) process.exitCode = 1;
}
