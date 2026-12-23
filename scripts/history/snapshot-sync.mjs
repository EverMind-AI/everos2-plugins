// The compatibility facade keeps the former entry point while the core replays the registered source.
import { adapters } from "./worker.mjs";

export async function syncSnapshot(host, _transcript, ...args) {
  if (!Object.hasOwn(adapters, host)) throw new Error("Unknown history source.");
  return adapters[host].syncHistory(...args);
}
