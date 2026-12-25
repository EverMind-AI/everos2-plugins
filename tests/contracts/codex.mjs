// Native adapter for the packaged JS implementation. No server or host is started.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import { runWorkspaceTool } from "../../codex/hooks/scripts/lib/workspace.js";
import { loadConfig } from "../../codex/hooks/scripts/lib/config.js";
import { redactInviteCodes } from "../../codex/hooks/scripts/lib/credentials.js";
import { credentialStatus } from "../../codex/hooks/scripts/lib/service.js";
import { recordingBlock } from "../../codex/hooks/scripts/lib/connection-policy.js";
import { keepApplication } from "../../codex/hooks/scripts/lib/pending-join.js";
import { resumeApplications } from "../../codex/hooks/scripts/lib/pairing.js";
import { redeemInvite, writeClientConfig } from "../../codex/hooks/scripts/lib/join.js";
import { invitationForAssistant, privateInput } from "../../codex/hooks/scripts/lib/private-input.js";
import { assistantScope, createClient } from "../../codex/hooks/scripts/lib/everos.js";
import { connectionKey, ensureConnectionScope, readState, updateState } from "../../codex/hooks/scripts/lib/state.js";

const { group, facts, server, receipt, destination, responses, hashes } = JSON.parse(fs.readFileSync(0, "utf8"));
const requests = [];
net.Socket.prototype.connect = () => assert.fail("Unexpected socket during unit test");
globalThis.fetch = async (url, init = {}) => {
  const headers = new Headers(init.headers);
  requests.push([init.method ?? "GET", url, headers.get("authorization"),
    init.body ? JSON.parse(init.body) : null, headers.get("x-everos-recording-check")]);
  const reply = responses[url];
  assert(reply, "Unexpected URL");
  return Response.json(reply.body, { status: reply.status, headers: reply.headers });
};

const cfg = loadConfig();
assert(!cfg.profileError && !cfg.needsApproval);
const sessionId = "contract";
const root = cfg.dataDir;
function commit() {
  writeClientConfig(cfg.clientConfig, {
    ...destination, spaceId: destination.space_id, assistant: cfg.assistant, profile: cfg.profile,
    authorized: true, recover: facts.recover, expected: cfg.profileSnapshot, globalFile: cfg.globalFile,
  });
}
async function exercise() {
  switch (group) {
    case "invitation":
      return redeemInvite({
        rawCode: facts.input, config: cfg, review: true, action: facts.action ?? "inspect",
        expectedProject: facts.expectedProject, expectedTarget: facts.expectedTarget,
      });
    case "privacy": {
      const api = createClient(cfg);
      const probe = async (request) => {
        try {
          return await request;
        } catch (error) {
          if (error.code !== "CREDENTIAL_IN_INPUT") throw error;
          assert(!error.message.includes(facts.input));
          return error.code;
        }
      };
      const query = facts.input;
      const intercepted = privateInput(query);
      const masked = redactInviteCodes(query);
      return {
        intercepted,
        ...(masked.includes("[redacted-confirmation]") ? { masked } : {}),
        invitation: intercepted && invitationForAssistant(query),
        recall: await probe(api.search({ query, top_k: 3, tier: "medium", track: "work" })),
        capture: await probe(api.add({ session_id: sessionId, messages: [{ role: "user", content: query }] })),
      };
    }
    case "identity": {
      const me = {};
      const reason = await credentialStatus(cfg, facts.target ?? server, fetch, undefined, data => Object.assign(me, data));
      return { reason, subject: me.subject?.id, space: me.space_id || undefined };
    }
    case "application": {
      keepApplication(cfg, receipt);
      if (facts.stale) {
        fs.writeFileSync(cfg.clientConfig, JSON.stringify(facts.stale));
        assert(loadConfig().needsApproval);
      }
      if (facts.switch) commit();
      const resume = () => resumeApplications({
        config: loadConfig(), trigger: facts.trigger ?? "status", projectId: facts.project,
      });
      const results = await resume();
      if (facts.retry) results.push(...await resume());
      for (const result of results) {
        assert(!["proof", "candidate", "key", "context", "verifier"].some(field => field in result));
      }
      return results.map(r => r.status === "joined" ? {
        reason: r.status, project: r.project_id, subject: r.subject_id, access: r.access, space: r.space_id,
      } : { reason: r.status });
    }
    case "anchor": {
      // The JS adapter exposes wire booleans and typed errors, Hermes a reason.
      try {
        const check = await createClient(cfg).recordingCheck(hashes);
        if (check.pending_approval) return "pending_approval";
        return check.pause ? "paused" : null;
      } catch (error) {
        if (error.status === 404) return "upgrade";
        if (error.code === "INVALID_CHECK") return "unverified";
        throw error;
      }
    }
    case "recording": {
      const client = createClient(cfg);
      const scope = await assistantScope(client);
      const me = await client.me();
      const reason = recordingBlock(scope, me.projects, facts.project);
      return { reason, destination: reason ? null : facts.project ?? "personal" };
    }
    case "status":
    case "lookup": {
      const status = group === "status";
      updateState(root, sessionId, {
        initialProject: facts.project, destination: facts.personal ? "personal" : "auto",
        connKey: connectionKey(cfg),
      });
      const before = readState(root, sessionId);
      const result = await runWorkspaceTool(
        status ? "everos_status" : "everos_connector",
        status ? {} : { action: "list", ...facts.extra },
        { config: cfg, sessionId, cwd: process.env.HOME },
      );
      assert.deepEqual(readState(root, sessionId), before);
      if (!status) return result.ok ? JSON.parse(result.text) : { ok: false };
      const { connection, capture, recall, project_reads } = JSON.parse(result.text);
      return { connection, capture, recall, project_reads: Boolean(project_reads) };
    }
    case "session": {
      const initialProject = Object.hasOwn(facts, "project") ? facts.project : "A";
      updateState(root, sessionId, {
        initialProject, upload: facts.upload ?? true, connKey: connectionKey(cfg),
      });
      const other = { ...cfg, ...facts.change, spaceId: facts.change.space_id ?? cfg.spaceId };
      let state = ensureConnectionScope(root, sessionId, other).state;
      if (facts.resume) {
        assert(state.targetPaused);
        state = ensureConnectionScope(root, sessionId, cfg).state;
      }
      return { paused: !!state.targetPaused, upload: state.upload, project: state.initialProject };
    }
    case "commit": {
      if (facts.stale) fs.writeFileSync(cfg.clientConfig, JSON.stringify(facts.stale), { mode: 0o600 });
      try {
        commit();
        return "saved";
      } catch (error) {
        if (/pins a different identity|connection changed before saving/.test(error.message)) return "blocked";
        throw error;
      }
    }
    default:
      assert.fail("Unknown contract");
  }
}
const outcome = await exercise();
process.stdout.write(JSON.stringify({ outcome, requests }));
