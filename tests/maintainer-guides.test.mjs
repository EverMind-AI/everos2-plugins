import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const read = file => fs.readFileSync(new URL(file, root), "utf8");

function links(file) {
  const matches = read(file).matchAll(/\]\(([^\s)]+)\)/g);
  return [...matches].map(([, ref]) => new URL(ref, new URL(file, root)));
}

test("contributors and agents can find the same architecture and release process", () => {
  for (const file of ["AGENTS.md", "README.md"]) {
    const refs = links(file).map(url => url.href);
    for (const path of ["ARCHITECTURE.md", "RELEASING.md"]) {
      assert.ok(refs.includes(new URL(path, root).href), file + " must link to " + path);
    }
  }
  assert.ok(links("ARCHITECTURE.md").some(url => url.href === new URL("build/plugin-registry.mjs", root).href));
  assert.equal(fs.existsSync(new URL("CLAUDE.md", root)), false);
});

test("local guide links, section anchors and diagram sources resolve inside this repository", () => {
  for (const file of ["AGENTS.md", "ARCHITECTURE.md", "README.md", "RELEASING.md"]) {
    for (const url of links(file)) {
      if (url.protocol !== "file:") continue;
      const problem = file + " links to " + url.href;
      assert.ok(url.href.startsWith(root.href) && fs.existsSync(url), problem);
      if (!url.hash || !url.pathname.endsWith(".md")) continue;
      const content = fs.readFileSync(fileURLToPath(url), "utf8");
      if (content.includes(`<a name="${url.hash.slice(1)}">`)) continue;
      const headings = [...content.matchAll(/^#+ (.+)$/gm)];
      assert.ok(headings.some(([, heading]) =>
        heading.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-") === url.hash.slice(1)), problem);
    }
  }
});
