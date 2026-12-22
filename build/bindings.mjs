/** Resolve the core's private imports at assembly time. No runtime registry. */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { HostAdapter, Interaction, TranscriptReader } from "../ports/host.mjs";
import { ServiceAdapter, MemoryClient } from "../ports/service.mjs";
import { Network } from "../ports/network.mjs";
import { ProfileStore, LocalState } from "../ports/storage.mjs";
import { checkHostDecisions } from "./host-decisions.mjs";
import { assistants } from "./plugin-registry.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const resolve = createRequire(new URL("../core/index.js", import.meta.url)).resolve;
const bindings = new Map();

function bind(contract, directories) {
  for (const [name, operations] of Object.entries(contract)) {
    const specifier = "#everos/" + name;
    const source = path.relative(root, resolve(specifier)).split(path.sep).join("/");
    if (bindings.has(specifier) || !directories.some(dir => source.startsWith(dir + "/"))) {
      throw Error("Invalid port binding: " + specifier + " -> " + source);
    }
    bindings.set(specifier, { source, operations });
  }
}

for (const port of [HostAdapter, Interaction, TranscriptReader]) bind(port, ["adapters/hosts"]);
for (const port of [ServiceAdapter, MemoryClient]) bind(port, ["adapters/services"]);
bind(Network, ["infra"]);
for (const port of [ProfileStore, LocalState]) bind(port, ["infra", "compat"]);

export function provider(specifier) {
  const port = bindings.get(specifier);
  if (!port) throw Error("Unknown port: " + specifier);
  return port.source;
}

// Neither a host binding nor a canonical import may use a generated package.
// Only the history catalogue collects transcript readers across adapters.
function hostOwner(file) {
  const [layer, kind, host] = file.split("/");
  if (layer === "adapters" && kind === "hosts" && Object.hasOwn(assistants, host)) return host;
}

export function checkAssistantSource(host, source, importer) {
  const file = path.posix.normalize(source);
  const owner = hostOwner(file);
  const reader = importer?.startsWith("adapters/hosts/history/") && /\/(?:transcript\.js|history\.mjs)$/.test(file);
  if (Object.hasOwn(assistants, file.split("/")[0]) || (owner && host !== owner && !reader)) {
    throw Error("Assistant boundary: " + (importer || host) + " cannot depend on " + source);
  }
}

// Block native sends in adapters and core even when no module is imported.
const nativeNetwork = /(?:["'](?:node:)?(?:https?|http2|net|tls|dgram|undici|node-fetch|axios|got)["']|\bfetch\b|\bfetchImpl\s*(?:\?\.)?\s*\(|\b(?:globalThis|global|window)\s*(?:\.fetch\b|\[["']fetch["']\])|\b(?:new\s+)?(?:WebSocket|XMLHttpRequest|EventSource)\b|=\s*fetchImpl\b)/;

export function usesNetwork(source) {
  return source.split("\n").some(line => !/^\s*(?:\/\/|\*)/.test(line) && nativeNetwork.test(line));
}

// Only named operations cross a port. Reject namespace and side-effect
// imports even when the provider happens to expose a matching function.
function checkOperations(file, source) {
  if (usesNetwork(source) && !["infra/http.js", "infra/loopback.js", "infra/browser-http.js"].includes(file)) {
    throw Error("Network access must use a port: " + file);
  }
  const used = new Map();
  const named = /\b(?:import|export)\s*\{([^{}]*)\}\s*from\s*["'](#everos\/[^"']+)["']|\bconst\s*\{([^{}]*)\}\s*=\s*await\s+import\(\s*["'](#everos\/[^"']+)["']\s*\)/g;
  for (const match of source.matchAll(named)) {
    const name = match[2] ?? match[4];
    const methods = (match[1] ?? match[3]).split(",").map(s => s.trim().split(/\s+as\s+|:/)[0]).filter(Boolean);
    const port = bindings.get(name);
    if (!port || !methods.length || methods.some(method => !port.operations.includes(method))) {
      throw Error("Undeclared port operation: " + file + " -> " + name + " " + methods.join(", "));
    }
    used.set(name, (used.get(name) ?? 0) + 1);
  }
  const core = file.startsWith("core/");
  if (core) checkHostDecisions(file, source);
  if (core && /\bimport\s*\(\s*(?!\s*["'])|\brequire\s*\(|\bimport\.meta\b/.test(source)) {
    throw Error("Core dependency must use a port: " + file);
  }
  const imports = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;
  for (const [, target] of source.matchAll(imports)) {
    if (target.startsWith("#everos/")) {
      if (target === "#everos/http" && !file.startsWith("adapters/services/") ||
          target === "#everos/loopback" && !file.startsWith("adapters/hosts/interaction/")) {
        throw Error("Unexpected network dependency: " + file + " -> " + target);
      }
      if (!used.get(target)) throw Error("Undeclared port operation: " + file + " -> " + target);
      used.set(target, used.get(target) - 1);
      continue;
    }
    const local = path.posix.join(path.posix.dirname(file), target);
    if (!core) {
      if (target.startsWith(".")) checkAssistantSource(hostOwner(file), local, file);
      const crossing = (file.startsWith("adapters/hosts/") && local.startsWith("adapters/services/")) ||
        (file.startsWith("adapters/services/") && local.startsWith("adapters/hosts/"));
      const storage = file.startsWith("adapters/") && local.startsWith("infra/");
      const bypass = file.startsWith("infra/") && local.startsWith("adapters/");
      if (crossing || storage || bypass) throw Error("Adapter dependency must use a port: " + file + " -> " + target);
      continue;
    }
    if (["node:crypto", "node:path"].includes(target)) continue;
    if (target.startsWith(".") && /^(?:core|ports)\//.test(local)) continue;
    throw Error("Core dependency must use a port: " + file + " -> " + target);
  }
}

// Inspect canonical sources, including the optional history bundle and the
// two sides of every declared port, before touching any installed package.
export function validateCore() {
  for (const dir of ["core", "adapters", "infra", "compat", "ports"]) {
    for (const name of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      if (!/\.[cm]?js$/.test(name)) continue;
      const file = dir + "/" + name.split(path.sep).join("/");
      checkOperations(file, fs.readFileSync(path.join(root, file), "utf8"));
    }
  }
}

export function declaredPorts() {
  return bindings.entries();
}
