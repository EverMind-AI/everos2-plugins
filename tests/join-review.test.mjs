// The two browser routes share a script but make different promises on submission.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { assistants, hosts } from "../build/plugin-registry.mjs";

const page = fs.readFileSync(new URL("../codex/join.html", import.meta.url), "utf8");
const script = new vm.Script(page.match(/<script>([\s\S]*?)<\/script>/)[1]);

async function pendingReceipt(pathname, assistant = "codex") {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {});
    return elements.get(id);
  };
  const requests = [];
  await script.runInNewContext({
    AbortSignal,
    document: { getElementById: element, querySelector: element },
    location: { pathname, hash: "#pair=" + assistant + "." + "a".repeat(64) },
    navigator: { language: "en" },
    async fetch(url) {
      requests.push(url);
      const data = { assistant, status: "pending_approval" };
      return { ok: true, json: async () => ({ data }) };
    },
  });
  assert.deepEqual(requests, [pathname + "/review"]);
  return [element("heading").textContent, element("result").textContent];
}

test("the join receipt confirms submission without claiming a current approval state", async () => {
  const [heading, result] = await pendingReceipt("/plugins/join");
  assert.equal(heading, "Request submitted");
  assert.match(result, /This page confirms submission only/);
  assert.match(result, /Ask your assistant to check the current result/);
  assert.doesNotMatch(result, /Waiting for approval/);
  const [accept] = await pendingReceipt("/plugins/accept");
  assert.match(accept, /Waiting for approval/);
});

test("every packaged page accepts each registered assistant's review link", async () => {
  for (const host of Object.keys(assistants)) {
    const html = fs.readFileSync(new URL("../" + host + "/join.html", import.meta.url), "utf8");
    assert.equal(html, page, host);
    const [heading] = await pendingReceipt("/plugins/join", host);
    assert.equal(heading, "Request submitted", host);
  }
});

test("registered web commands are understood by the installed plugins", async () => {
  for (const [id, { prefix }] of Object.entries(hosts)) {
    const command = prefix === "everos " ? "/everos web" : prefix + "web";
    const { parseCommand } = await import("../" + id + "/hooks/scripts/lib/command-input.js");
    assert.deepEqual(parseCommand(command + " 123456"), { name: "web", code: "123456" }, id);
    assert.ok(parseCommand("everos web 123456").error, id);
  }
});
