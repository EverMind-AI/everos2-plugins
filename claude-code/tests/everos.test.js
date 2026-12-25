import test from "node:test";
import assert from "node:assert/strict";
import { createClient, deadline, describeError } from "../hooks/scripts/lib/everos.js";
import { startFakeEngine, KEY, deadUrl } from "./helpers/fake-engine.js";

test("every call shows the key and unwraps data", async () => {
  const engine = await startFakeEngine();
  try {
    const me = await createClient({ url: engine.url, key: KEY }).me(deadline(2000));
    assert.equal(me.subject.id, "alice");
    assert.equal(engine.requests[0].authorization, `Bearer ${KEY}`);
  } finally { await engine.close(); }
});

test("profile aggregation keeps review notices next to every retained line", async () => {
  const engine = await startFakeEngine({ profileFn: () => ({ items: [
    { id: "normal", content: "Lives in Singapore.", scope: { kind: "subject" } },
    { id: "review", content: "Likes short answers.\nUses Python.", scope: { kind: "subject" }, reviews: [{ reason: "correct", cause: "c1" }] },
  ] }) });
  try {
    const profile = await createClient({ url: engine.url, key: KEY }).getProfile(deadline(2000));
    assert.equal(profile.content, "Lives in Singapore.\n[Needs review: source corrected] Likes short answers.\n[Needs review: source corrected] Uses Python.");
  } finally { await engine.close(); }
});

test("an error envelope becomes an EverosError with status, code and details", async () => {
  const engine = await startFakeEngine({ anchors: { "path=/a": "p1", "path=/b": "p2" } });
  try {
    const client = createClient({ url: engine.url, key: KEY });
    await assert.rejects(
      client.openSession({ id: "s", anchors: ["path=/a", "path=/b"] }, deadline(2000)),
      (e) => e.status === 422 && e.code === "invalid_argument" && e.details.projects.length === 2,
    );
    const refused = await createClient({ url: engine.url, key: "evk_wrong" }).me(deadline(2000)).catch((e) => e);
    assert.equal(refused.status, 401);
    assert.equal(describeError(refused), "refused the key (401)");
  } finally { await engine.close(); }
});

test("a closed port is NETWORK_ERROR, a stalled engine is TIMEOUT", async () => {
  const closed = await createClient({ url: await deadUrl(), key: KEY }).me(deadline(2000)).catch((e) => e);
  assert.equal(closed.code, "NETWORK_ERROR");
  assert.equal(describeError(closed), "unreachable");
  const engine = await startFakeEngine({ stall: true });
  try {
    const started = Date.now();
    const slow = await createClient({ url: engine.url, key: KEY }).me(deadline(200)).catch((e) => e);
    assert.equal(slow.code, "TIMEOUT");
    assert.ok(Date.now() - started < 1500);
  } finally { await engine.close(); }
});
