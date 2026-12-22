// Keep the standalone v3 client compatible. The application only sees named operations.
import { createClient as createTransport } from "./everos.js";
import { memoryOperations } from "./client-view.js";

export { assistantScope, originalSessionPage, deadline, describeError } from "./everos.js";

export function createClient(config) {
  return memoryOperations(createTransport(config));
}
