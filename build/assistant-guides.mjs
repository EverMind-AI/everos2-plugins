// The package owns its instructions. Build the shared index from the same
// registrations as the browser and server, never from a hand-maintained list.
import fs from "node:fs";
import path from "node:path";

export function guideIndex(root, assistants, version) {
  const registered = new Set(assistants.map(agent => agent.id));
  // Catch a package or an adapter added without a corresponding registration.
  for (const [location, markers] of [
    [root, ["package.json", "plugin.yaml", "plugin.json", "mcp.js", "INSTALL.md", "join.html", "workspace.html"]],
    [path.join(root, "adapters/hosts"), ["automation.json", "index.js", "install.mjs"]],
  ]) {
    for (const entry of fs.readdirSync(location, { withFileTypes: true })) {
      if (!entry.isDirectory() || registered.has(entry.name)) continue;
      if (location === root && ["scripts", "node_modules"].includes(entry.name)) continue;
      if (markers.some(marker => fs.existsSync(path.join(location, entry.name, marker)))) {
        throw Error("Unregistered assistant " + entry.name + " in " + location);
      }
    }
  }
  const links = assistants.map(({ id, name }) => {
    const dir = path.join(root, id);
    const guide = path.join(dir, "INSTALL.md");
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
        !fs.lstatSync(guide, { throwIfNoEntry: false })?.isFile() || !fs.readFileSync(guide, "utf8").trim()) {
      throw Error("Missing or invalid " + id + "/INSTALL.md");
    }
    const label = name.replace(/[\\[\]<>]/g, "\\$&");
    return "[" + label + "](https://github.com/EverMind-AI/everos2-plugins/blob/main/" + id + "/INSTALL.md)";
  });
  return [
    "<!-- BEGIN generated assistant guides -->",
    "**EverOS `" + version + "`**",
    "",
    links.join(" · "),
    "<!-- END generated assistant guides -->",
  ].join("\n");
}
