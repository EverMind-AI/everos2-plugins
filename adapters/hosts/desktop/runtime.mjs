// Read the host's own built payload, never another assistant's installation.
import fs from "node:fs";
import path from "node:path";

export const { commands: events } = JSON.parse(fs.readFileSync(new URL("./hooks/automation.json", import.meta.url)));

// Bind the entire payload at build time. A partial update must fail before
// either installer replaces working files or publishes updated hooks.
const files = /* desktop runtime files */ null;

export function runtimeFiles(source) {
  return new Map(files.map(name => {
    const file = path.join(source, name);
    if (!fs.lstatSync(file).isFile()) throw new Error("Invalid desktop plugin file: " + name);
    return [name, fs.readFileSync(file, "utf8")];
  }));
}

export function runtimeMatches(root, payload) {
  return [...payload].every(([relative, data]) => {
    const file = path.join(root, relative);
    return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
      fs.readFileSync(file, "utf8") === data;
  });
}
