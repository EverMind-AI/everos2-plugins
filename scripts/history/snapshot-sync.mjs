// Preserve the former snapshot entry point. The registered reader owns
// the transcript format, identity and shared history upload implementation.
import { adapters } from "./worker.mjs";

export async function syncSnapshot(host, _transcript, ...args) {
  if (!Object.hasOwn(adapters, host)) throw new Error("Unknown history source.");
  return adapters[host].syncHistory(...args);
}
