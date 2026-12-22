import path from "node:path";
import { historyHosts, historyReaderFor } from "./plugin-registry.mjs";
import { hostDirs, historyRoots } from "../adapters/hosts/history/locations.mjs";

export function checkHistoryRegistration() {
  const roots = historyRoots(path.resolve("isolated-home"), {});
  const owners = new Map();
  for (const id of historyHosts) {
    if (!Object.hasOwn(hostDirs, historyReaderFor(id))) {
      throw Error("Invalid history reader registration: " + id);
    }
    const dir = roots[id];
    if (!dir || !path.isAbsolute(dir)) throw Error("Missing default history directory: " + id);
    const key = path.normalize(dir);
    if (owners.has(key)) throw Error("Shared default history directory: " + owners.get(key) + ", " + id);
    owners.set(key, id);
  }
}
