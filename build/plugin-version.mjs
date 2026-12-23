// One package release for the marketplace, each standalone install and the
// running tools. Engine-hosted archives apply their own content version.
import fs from "node:fs";
import path from "node:path";

// Project releases use stable X.Y.Z or X.Y.Z-dev.N. Compare numbers so that
// e.g. dev.10 follows dev.9 and the stable version follows its previews.
function parts(version) {
  const match = typeof version === "string" && version.length <= 64 &&
    /^(\d+)\.(\d+)\.(\d+)(?:-dev\.(\d+))?$/.exec(version);
  if (!match || match.slice(1).some(n => n !== undefined &&
      (!Number.isSafeInteger(Number(n)) || String(Number(n)) !== n))) {
    throw Error("Expected an EverOS release version (X.Y.Z or X.Y.Z-dev.N)");
  }
  return match.slice(1).map(n => n === undefined ? Infinity : Number(n));
}

export function releaseVersion(root, previous) {
  const manifest = fs.existsSync(path.join(root, "package.json")) ? "package.json" : "../../package.json";
  const { name, version } = JSON.parse(fs.readFileSync(path.join(root, manifest), "utf8"));
  if (name !== "everos2-plugins") throw Error("Expected the EverOS plugin source package");
  const current = parts(version);
  if (previous !== undefined) {
    const before = parts(previous);
    const index = current.findIndex((n, i) => n !== before[i]);
    if (index < 0 || current[index] < before[index]) {
      throw Error("Increase the plugin version before publishing another release");
    }
  }
  return version;
}

export function syncVersions(root, plugins, version, section) {
  // Only the version field in these otherwise hand-maintained files is generated.
  const json = file => section(file, /^([ \t]*"version":\s*")[^"]+"/gm,
    (_, prefix) => prefix + version + '"');
  json(".claude-plugin/marketplace.json");
  for (const host of plugins) {
    if (host === "hermes") {
      section(host + "/plugin.yaml", /^version: .*$/gm, "version: " + version);
      continue;
    }
    json(host + "/package.json");
    for (const dir of ["", "." + host + "-plugin", ".claude-plugin"]) {
      const file = path.posix.join(host, dir, "plugin.json");
      if (fs.existsSync(path.join(root, file))) json(file);
    }
  }
}
