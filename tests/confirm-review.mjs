import assert from "node:assert/strict";
import { createInterface } from "node:readline";

// Respond through the host protocol only. The tool arguments cannot grant consent.
export function sendProjectChoice(child, request, choice) {
  const write = msg => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const timer = setTimeout(() => child.kill(), 15000);
  child.once("close", () => clearTimeout(timer));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    const msg = JSON.parse(line);
    if (msg.id === 0) write(request);
    if (msg.method === "elicitation/create") {
      const result = choice === "accept" ? { action: choice, content: { onlyHere: true } } : { action: choice };
      write({ id: msg.id, result });
    }
    if (msg.id === request.id) child.stdin.end();
  });
  write({ id: 0, method: "initialize", params: { protocolVersion: "2025-11-25",
    capabilities: { elicitation: { form: {} } }, clientInfo: { name: "join-tests", version: "1" } } });
}

export async function confirmInChat(reason, reply) {
  assert.match(reason, /Review project/);
  assert.doesNotMatch(reason, /#pair=|\/plugins\/accept|核对码/);
  const response = await reply(reason.includes("确认加入") ? "确认加入" : "Confirm join");
  assert.equal(response.json.continue, false);
}

// Exercise the plugin's own one-use loopback HTTP listener in legacy transport
// tests. Never follow a remote link from tool text.
export async function confirmReview(message, displayName = "Alice Wu", accept = true) {
  const match = message.match(/(http:\/\/127\.0\.0\.1:\d+\/plugins\/(?:join|accept))#pair=[a-z][a-z0-9-]{0,63}\.([0-9a-f]{64})/);
  assert.ok(match, "expected an invitation to review on this computer");
  const [, page, challenge] = match;
  const send = async (action, body) => {
    const res = await fetch(page + "/" + action, {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json", origin: new URL(page).origin, "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ challenge, ...body }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).data;
  };
  const preview = await send("review", {});
  assert.equal(preview.status, "waiting");
  const member = page.endsWith("/accept");
  if (member) {
    assert.doesNotMatch(message, /\b[A-F0-9]{4} [A-F0-9]{4}\b|核对码/);
    assert.ok(preview.account);
    assert.ok(!preview.needs_name && !preview.outside_projects);
  }
  const data = await send("confirm", member ? { accept } : { accept, display_name: displayName });
  assert.equal(data.status, accept ? "joined" : "cancelled");
}
