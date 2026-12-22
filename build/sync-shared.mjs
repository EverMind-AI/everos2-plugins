#!/usr/bin/env node
/** Build once from canonical sources. Never use installed copies as input. */
import fs from "node:fs";
import path from "node:path";
import { renderSkill } from "./skills.mjs";
import { checkHistoryRegistration } from "./history-registration.mjs";
import { checkAssistantSource, provider, validateCore } from "./bindings.mjs";
import { fileURLToPath } from "node:url";
import { assistants, entries, hosts, lib } from "./plugin-registry.mjs";
import { guideIndex } from "./assistant-guides.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
validateCore();
const args = process.argv.slice(2);
if (args.length > 1 || args.length && !["--check", "--build"].includes(args[0])) {
  throw Error("Use sync-shared.mjs [--check|--build]. Edit the shared source or host adapter.");
}
const build = args[0] === "--build";
const issues = [], writes = [];

// The browser, Python and the standalone installer cannot import the build
// registry at runtime. Derive their local copies during the same checked build.
const plugins = Object.keys(assistants);
if (Object.hasOwn(hosts, "hermes")) throw Error("Duplicate assistant registration");
const loginAgents = plugins.map(id => {
  const { name, prefix } = assistants[id];
  // Bare "everos web 123456" is a retired confirmation format. Desktop
  // callers use the explicit slash command accepted by the current parser.
  const command = prefix === "everos " ? "/everos web" : prefix + "web";
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || id === "constructor" || id === "prototype" ||
      typeof name !== "string" || !name.trim() || /[\x00-\x1f]/.test(name) ||
      !["$everos:web", "/everos:web", "/everos-web", "/everos web"].includes(command)) {
    throw Error("Invalid assistant registration: " + id);
  }
  return { id, name, command };
});
const names = JSON.stringify(Object.fromEntries(loginAgents.map(({id, name}) => [id, name])))
  .replaceAll("<", "\\u003c");
function generated(file, content) {
  const target = path.resolve(root, file);
  if (fs.existsSync(target)) {
    if (!fs.lstatSync(target).isFile()) throw Error("Unsafe output " + file);
    if (fs.readFileSync(target, "utf8") === content) return;
  }
  if (build) writes.push([target, content, false]);
  else issues.push("Stale assistant registry in " + file);
}
function section(file, pattern, replacement) {
  const source = fs.readFileSync(path.resolve(root, file), "utf8");
  if (source.match(pattern)?.length !== 1) throw Error("Invalid registry section in " + file);
  const text = source.replace(pattern, () => replacement);
  generated(file, text);
  return text;
}
section("CONNECT.md", /^<!-- BEGIN generated assistant guides -->$[\s\S]*?^<!-- END generated assistant guides -->$/gm,
  guideIndex(root, loginAgents));
checkHistoryRegistration();
generated("scripts/desktop-skills.mjs", fs.readFileSync(path.join(root, "adapters/hosts/desktop/skills.mjs"), "utf8"));
const managed = plugins.filter(id => assistants[id].managed);
section("scripts/install.mjs", /^const DESKTOP_HOSTS = \[.*\];$/gm,
  "const DESKTOP_HOSTS = [" + managed.map(id => JSON.stringify(id)).join(", ") + "];");
const profileSource = entries("hermes").get("profile_store.py");
const profiles = section(profileSource, /^AssistantId = Literal\[\n(?:    "[a-z][a-z0-9-]*",\n)+\]$/gm, [
  "AssistantId = Literal[", ...plugins.toSorted().map(id => '    "' + id + '",'), "]",
].join("\n"));
const relative = (file, target) => {
  const link = path.posix.relative(path.posix.dirname(file), target);
  return link.startsWith(".") ? link : "./" + link;
};

function render(host, source, output, targets) {
  if (source === profileSource) return profiles;
  let text = fs.readFileSync(path.join(root, source), "utf8");
  if (output.endsWith("/SKILL.md")) return renderSkill(host, output.split("/")[1], text);
  if (output === "runtime.mjs") {
    const marker = "/* desktop runtime files */ null";
    if (!text.includes(marker)) throw Error("Missing desktop runtime file list");
    const files = [...entries(host).keys()].filter(name => name.startsWith("hooks/") ||
      name === "mcp.js" || name === "join.html" || name === "workspace.html");
    // The installed MCP server resolves the worker next to its own package,
    // independently of any user-editable copy in the desktop skills folder.
    if (hosts[host].history !== false) files.push("skills/import-history/scripts/history.mjs");
    return text.replace(marker, JSON.stringify(["package.json", "INSTALL.md", ...files], null, 2));
  }
  if (output === "workspace.html") {
    return text.replace("/* inline browser-http */", () => fs.readFileSync(path.join(root, "infra/browser-http.js"), "utf8"));
  }
  if (output === "join.html") {
    // Both a standalone installation and the engine serve this same one-file page.
    const registry = "/* registered assistants */ {}";
    if (!text.includes(registry)) throw Error("Missing browser assistant registry slot");
    text = text.replace(registry, () => names);
    const marker = "/* inline browser-http */";
    if (!text.includes(marker)) throw Error("Missing browser review transport slot");
    const dependencies = ["infra/browser-http.js", "adapters/services/browser-review.js"];
    return text.replace(marker, () => dependencies.map(file =>
      fs.readFileSync(path.join(root, file), "utf8")).join("\n"));
  }
  if (!/\.[cm]?js$/.test(output)) return text;
  const options = hosts[host];
  if (source === "ports/constants.js") {
    const settings = {
      AGENT_NAME:host, COMMAND_PREFIX:options.prefix, SESSION_CONTROLS:!!options.controls,
      FILTER_SETUP:!!options.filterSetup, HISTORY_IMPORT:options.history !== false,
      LOCAL_COMMAND_PREFIX: options.native ? options.prefix : "everos ",
      HOST_REVIEW:!options.native, BUILTIN_BROWSER:!!options.builtinBrowser,
    };
    text = text.replace(/^export const (\w+) = .*;$/gm, (line, key) =>
      Object.hasOwn(settings,key) ? "export const " + key + " = " + JSON.stringify(settings[key]) + ";" : line);
  }
  // Resolve the same internal package imports used by Node and the history
  // builder. The installed files need neither this repository nor its manifest.
  return text.replace(/(\bfrom\s+|\bimport\(\s*|\brequire\(\s*|\bimport\s+)(["'])((?:\.|#)[^"']+)\2/g,
    (_, start, quote, specifier) => {
      const port = specifier.startsWith("#everos/");
      const resolved = port
        ? provider(specifier)
        : path.posix.normalize(path.posix.join(path.posix.dirname(source), specifier));
      if (source.startsWith("core/") && !port && !/^(?:core|ports)\//.test(resolved)) {
        throw Error("Core dependency must use a port: " + source + " -> " + specifier);
      }
      const target = targets.get(resolved);
      if (!target) throw Error("Unbound dependency " + source + " -> " + resolved);
      return start + quote + relative(output, target) + quote;
    });
}

for (const host of plugins) {
  const files = entries(host);
  for (const source of files.values()) checkAssistantSource(host, source);
  const targets = new Map([...files].map(([out, src]) => [src, out]));
  targets.set("ports/transcript.js", lib + "transcript.js");
  targets.set("ports/hook-io.js", lib + "hook-io.js");
  targets.set("adapters/hosts/mcp/mcp-client.js", lib + "mcp-client.js");
  targets.set("adapters/hosts/mcp/skills/import-history/scripts/history.mjs","skills/import-history/scripts/history.mjs");
  if (hosts[host]) {
    const directory = path.join(root, host, lib);
    for (const name of fs.existsSync(directory) ? fs.readdirSync(directory) : []) {
      if (/\.[cm]?js$/.test(name) && !files.has(lib + name)) issues.push("Unclassified " + host + "/" + name);
    }
    if (!files.has(lib + "transcript.js")) issues.push("Missing transcript reader for " + host);
  }
  for (const [output, source] of files) {
    const file = path.join(root, host, output);
    const text = render(host, source, output, targets);
    const executable = output.endsWith("node.sh") || (output === "mcp.js" && !!hosts[host]?.generic);
    if (fs.existsSync(file)) {
      if (!fs.lstatSync(file).isFile()) throw Error("Unsafe output " + file);
      const correctMode = process.platform === "win32" || Boolean(fs.statSync(file).mode & 0o100) === executable;
      if (correctMode && fs.readFileSync(file, "utf8") === text) continue;
    }
    if (build) writes.push([file, text, executable]);
    else issues.push("Stale " + host + "/" + output + " from " + source);
  }
}
if (issues.length) {
  console.error(issues.join("\n"));
  process.exitCode = 1;
} else {
  for (const [file, text, executable] of writes) {
    fs.mkdirSync(path.dirname(file), { recursive:true });
    const mode = executable ? 0o755 : 0o644;
    fs.writeFileSync(file, text, { mode });
    if (process.platform !== "win32") fs.chmodSync(file, mode);
  }
  console.log(build ? "Updated " + writes.length + " distribution files." : "Verified " + Object.keys(hosts).length + " standalone JavaScript plugins and shared Hermes assets.");
}
