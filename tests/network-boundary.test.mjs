import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { usesNetwork } from "../build/bindings.mjs";
import { entries, hosts } from "../build/plugin-registry.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = path => readFileSync(root + path, "utf8");

// Include indirect references as well as calls. A request may be injected by a
// legacy caller, but only the network implementation may invoke its sender.
const owners = new Set(["infra/http.js", "infra/loopback.js", "infra/browser-http.js"]);
const protocol = /\bstatus\s*[!=]==?\s*[1-5]\d{2}\b|\bHTTP (?:\(\?:)?[45]\d{2}|\/api\/v3\/|#everos\/http\b/;
function handlesProtocol(source) {
  return source.split("\n").some(line => !/^\s*(?:\/\/|\*)/.test(line) && protocol.test(line));
}

test("source, local review and history use the network port; core never sends requests", () => {
  const violations = [];
  for (const dir of ["core", "ports", "compat", "infra", "adapters"]) {
    for (const name of readdirSync(root + dir, {recursive:true})) {
      const file = dir + "/" + name;
      if (!/\.(?:[cm]?[jt]s|html)$/.test(file) || owners.has(file)) continue;
      const logic = file.startsWith("core/") || file.startsWith("adapters/hosts/");
      const source = read(file);
      if (usesNetwork(source) || (logic && handlesProtocol(source))) violations.push(file);
    }
  }
  assert.deepEqual(violations.sort(), []);
});

for (const host of Object.keys(hosts)) {
  test(host + " ships the network implementation and keeps native sends out of every other runtime module", () => {
    const files = entries(host);
    const senders = [...files].filter(([out]) => /\.[cm]?js$/.test(out) && usesNetwork(read(host + "/" + out)));
    assert.deepEqual(senders.filter(([,source]) => !owners.has(source)).map(([out]) => out), []);
    assert.ok(senders.some(([,src]) => src === "infra/http.js"));
  });

  test(host + " identity uses the installed network module and preserves cancellation", async () => {
    const { createClient } = await import("../" + host + "/hooks/scripts/lib/everos.js");
    const signal = AbortSignal.abort();
    const sends = [];
    // A real aborted fetch issues no network traffic. Capture its immediate
    // caller at the legacy injection seam to detect shortcuts in built code.
    const client = createClient({
      url: "http://127.0.0.1:1",
      key: "test",
      fetchImpl(url, options) {
        sends.push({ url, options, stack: new Error().stack });
        return fetch(url, options);
      },
    });
    await assert.rejects(client.me(signal), { code:"TIMEOUT" });
    assert.equal(sends.length, 1);
    assert.match(sends[0].stack, /at sendHttp .*[/\\]http\.js:/);
    assert.equal(sends[0].url, "http://127.0.0.1:1/api/v3/me");
    assert.equal(sends[0].options.redirect, "error");
    assert.equal(sends[0].options.signal, signal);
  });
}

test("MCP transport identifies service failures before the host selects its hint", async () => {
  const { mcpFailure } = await import("../adapters/services/mcp-transport.js");
  assert.equal(mcpFailure("HTTP 403: pending_approval"), "pending");
  assert.equal(mcpFailure("HTTP 401: no longer valid"), "rejected");
  assert.equal(mcpFailure("HTTP 403: not a member"), "restricted");
  assert.equal(mcpFailure("connection interrupted"), "unavailable");
  assert.equal(mcpFailure(""), null);
});

test("every standalone review page embeds the same service and browser implementations once", () => {
  for (const host of [...Object.keys(hosts), "hermes"]) {
    for (const name of ["join.html", "workspace.html"]) {
      const filename = host + "/" + name;
      let page = read(filename);
      const modules = ["infra/browser-http.js"];
      if (name === "join.html") modules.push("adapters/services/browser-review.js");
      for (const module of modules) {
        const parts = page.split(read(module));
        assert.equal(parts.length, 2, filename + " " + module);
        page = parts.join("");
      }
      assert.equal(usesNetwork(page), false, filename);
      assert.equal(handlesProtocol(page), false, filename);
    }
  }
});
