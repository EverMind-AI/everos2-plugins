import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../codex/hooks/scripts/lib/config.js";
import { existingRequest } from "../codex/hooks/scripts/lib/complete-invitation.js";
import { redeemInvite } from "../codex/hooks/scripts/lib/redeem-invite.js";
import { resumeApplications } from "../codex/hooks/scripts/lib/claim-credential.js";
import { askPerson } from "../adapters/hosts/interaction/choice.mjs";

test("an unfinished personal review is never presented as an administrator decision", () => {
  for (const lastStatus of ["awaiting_confirmation", "needs_confirmation", "unverified"]) {
    const result = existingRequest({ lastStatus, project_id: "p", proof: "private-receipt" });
    assert.equal(result.data.status, lastStatus);
    assert.doesNotMatch(result.message, /waiting for admin/i);
    assert.doesNotMatch(JSON.stringify(result), /private-receipt/);
  }
  assert.equal(existingRequest({request_id:"legacy"}).data.status, "pending_approval");
});

test("an expired or dismissed history choice does not count as a decision", async () => {
  await assert.rejects(askPerson(() => "timed_out", {}), /expir|timed out/i);
  await assert.rejects(askPerson(() => "unanswered", {}), /no choice/i);
  assert.equal(await askPerson(() => "cancel", {}), false);
  assert.equal(await askPerson(() => 0, {}), true);
});

for (const fault of ["timeout", "unreadable", "server error"]) {
  test("after a submission " + fault + ", recover the original request without repeating the write", async t => {
    const home = mkdtempSync(join(tmpdir(), "everos-recovery-"));
    t.after(() => rmSync(home, {recursive:true, force:true}));
    const env = { HOME:home, LANG:"en" };
    const calls = [];
    let progress = "pending_approval";
    const project = {project_id:"p", project_name:"Example"};
    const payload = data => Response.json({data});
    const fetchImpl = async (url, options) => {
      const op = new URL(url).pathname.split("/").pop();
      calls.push(op);
      if (op === "preview") return payload({...project, require_approval:true, supports_application_status:true});
      if (op === "redeem") {
        assert.ok(JSON.parse(options.body).proof_hash);
        if (fault === "timeout") throw new Error("submission interrupted");
        if (fault === "unreadable") return new Response("invalid");
        return new Response(null, {status:503});
      }
      if (op === "status" && JSON.parse(options.body).proof) {
        return payload({...project, subject_id:"user", request_id:"R", status:progress});
      }
      throw new Error("Unexpected request");
    };
    const submit = () => redeemInvite({rawCode:"abcdef".repeat(5), url:"https://example.test",
      config:loadConfig(env), env, review:true, fetchImpl});
    const first = await submit();
    assert.deepEqual(calls, ["preview", "redeem"]);
    assert.equal(first.ok, false);
    assert.match(first.message, /original|existing application/i);
    assert.doesNotMatch(first.message, /fresh code|refused|waiting for admin/i);
    assert.equal((await submit()).data.status, "unverified");
    const read = trigger => resumeApplications({config:loadConfig(env), trigger, env, fetchImpl});
    assert.deepEqual(await read("message"), []);
    assert.equal((await read("status"))[0].status, "pending_approval");
    assert.equal((await submit()).data.status, "pending_approval");
    assert.deepEqual(calls, ["preview", "redeem", "status"]);
    // The status endpoint can prove approval but cannot reissue the lost key.
    progress = "joined";
    assert.equal((await read("status"))[0].status, "needs_confirmation");
    assert.equal((await submit()).data.status, "needs_confirmation");
    assert.deepEqual(calls, ["preview", "redeem", "status", "status"]);
    assert.ok(!loadConfig(env).key);
  });
}

test("browser worker keeps the initiating conversation through pending project approval", async t => {
  const { createServer } = await import("node:http");
  const { setTimeout: wait } = await import("node:timers/promises");
  const { startPairing } = await import("../codex/hooks/scripts/lib/start-pairing.js");
  const { records } = await import("../codex/hooks/scripts/lib/application-api.js");
  const { sessionOrigin } = await import("../codex/hooks/scripts/lib/pending-join.js");
  const home = mkdtempSync(join(tmpdir(), "everos-invite-origin-"));
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: {
      status: "pending_approval", request_id: "pending", project_id: "P", space_id: "lab",
    } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }); });
  const url = "http://127.0.0.1:" + server.address().port;
  const env = { HOME: home, PATH: process.env.PATH, EVEROS_CLOUD_URL: url, EVEROS_CLOUD_WEB_URL: url };
  const cfg = loadConfig(env);
  const origin = sessionOrigin("original-chat");
  const reply = await startPairing("evr-inv-aaaaaaaa", cfg, env, undefined,
    AbortSignal.timeout(5000), { origin }, url);
  assert.equal(reply.data?.status, "awaiting_confirmation");
  for (let i = 0; i < 100 && !records(cfg).length; i++) await wait(50);
  const [row] = records(cfg);
  assert.equal(row?.lastStatus, "pending_approval");
  assert.equal(row.origin, origin);
  assert.ok(!JSON.stringify(row).includes("original-chat"));
  const { recall } = await import("../codex/hooks/scripts/lib/recall.js");
  const turn = (id, extra = {}) => recall({session_id:id, prompt:"我们开始今天的工作吧。", turn_id:"next"},
    {config:cfg, debug:()=>{}, ...extra});
  assert.equal(await turn("other-chat"), undefined);
  assert.equal(await turn("original-chat", { injectContext:false }), undefined);
  const hint = (await turn("original-chat"))?.additionalContext;
  assert.match(hint, /everos_status.*continue/);
  assert.doesNotMatch(hint, /evr-inv|http:|lab|original-chat/);
  assert.equal(records(cfg)[0].revision, row.revision);
});
