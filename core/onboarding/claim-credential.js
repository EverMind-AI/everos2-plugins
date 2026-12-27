import { AGENT_NAME } from "../../ports/constants.js";
import { withJoinLock } from "#everos/profiles";
import { accessClaims } from "#everos/claims";
import { projectAccess } from "#everos/identity";
import { writeClientConfig, deviceName } from "#everos/local-identity";
import { fixedProfile } from "#everos/configuration";
import { markOlderImports } from "../history/history-owner.js";
import { digest, applicationResult, matchesReceipt, receiptFields, resumeTracked, rememberCompletion, rememberPersonal, keepApplication } from "./pending-join.js";

// Share the exact same claim and verification path between a live browser
// review and a later foreground approval check. A pending reply *ends* watch.
async function claim(cfg, row, env, fetchImpl, signal, active, stage, checkpoint) {
  const result = status => applicationResult(row, status);
  if (!active()) return result("needs_confirmation");
  const claims = accessClaims(cfg, row.server, env, row.connectionRequest);
  if (!claims) return result("needs_confirmation");
  let data = row.received;
  if (!data) {
    const reply = await claims.receive(row, row.rejected ? null : cfg.key, AGENT_NAME, deviceName(), signal, fetchImpl);
    if (reply.failure) return result(reply.failure);
    data = reply.data;
    if (!data || !active()) return result("unverified");
    const status = claims.status(data);
    if (status === "awaiting_confirmation") return result(status);
    if (!matchesReceipt(row, data)) return result("needs_confirmation");
    // A project request can never be satisfied by a plain sign-in (or vice
    // versa), even before the server has assigned an application ID.
    if (status === "joined" && !claimTargetMatches(row, data)) return result("needs_confirmation");
    // Older services only returned a pending status. Keep the original
    // proof, but do not infer the project or use a key without verification.
    if (!row.connectionRequest && !row.project && !row.project_id && data.project_id) return result("needs_confirmation");
    if (status === "pending_approval") {
      Object.assign(row, receiptFields(data), { project_name: data.project_name ?? row.project_name });
      return result("pending_approval");
    }
    if (status === "rejected") return result("rejected");
    if (status !== "joined") return result("needs_confirmation");
    const switched = data.switched === true && cfg.key && !fixedProfile(env) && !row.rejected;
    if ((cfg.key && !data.key_reused && !switched && !row.rejected) ||
        (data.key_reused ? (!cfg.key || row.rejected || data.key) : !data.key)) return result("needs_confirmation");
    // A consumed grant must never be posted twice on a failed /me. Keep the
    // provisional credential private until identity and access are verified.
    row.received = { connection_request_id:data.connection_request_id, personal_history:data.personal_history, kind: data.kind, status: "joined", ...receiptFields(data), switched: Boolean(switched),
      key_reused: Boolean(data.key_reused), key: data.key };
    if (checkpoint && !await checkpoint()) return result("needs_confirmation");
  }
  if (claims.status(data) !== "joined" || !claimTargetMatches(row, data) || !matchesReceipt(row, data)) return result("needs_confirmation");
  const key = data.key_reused ? cfg.key : data.key;
  let identity;
  const valid = await claims.verify({ target: row.server, data, key,
    projectClaim: Boolean(data.project_id), fetchImpl, signal, onVerified: value => { identity = value; } });
  if (!valid) return result("unverified");
  if (!active()) return result("needs_confirmation");
  if (!data.key_reused) stage(() => {
    const name = writeClientConfig(cfg.clientConfig, { url: row.server, key, subject: data.subject_id,
      profile: cfg.profile, spaceId: data.space_id, assistant: AGENT_NAME, env,
      recover: row.rejected, independent: Boolean(data.switched || cfg.independent), expected: cfg.profileSnapshot,
      authorized: true, globalFile: cfg.globalFile });
    if (row.rejected && name !== cfg.profile) return result("needs_confirmation");
    if (row.rejected) {
      try { markOlderImports(cfg, identity); }
      catch { /* Unverified history remains attached to the old identity. */ }
    }
  });
  return { ...applicationResult({ ...row, ...data }, "joined", projectAccess(identity, data.project_id)), changed: !data.key_reused };
}

export function resumeApplications(options) {
  return resumeTracked(options, claim);
}

export function claimTargetMatches(row, data) {
  if (row.connectionRequest) {
    return /^[a-f0-9]{32}$/.test(data.connection_request_id) && digest(data.connection_request_id) === row.context &&
      (data.project_id == null || (typeof data.project_id === "string" && !!data.project_id.trim()));
  }
  // Until the identity check, legacy receipts may not have a project flag.
  if (!row.project && !row.project_id) return data.project_id == null;
  return typeof data.project_id === "string" && !!data.project_id.trim() &&
    (!row.project_id || data.project_id === row.project_id);
}


// Watching a foreground browser choice ends when the person submits it.
// Pending membership is revisited only on a later relevant host event.
export async function checkPairing(cfg, row, env, active, signal) {
  let apply;
  let answer = await claim(cfg, row, env, undefined, signal, active, write => { apply = write; });
  return withJoinLock(cfg.globalFile ?? cfg.clientConfig, undefined, () => {
    if (!active()) return { done: true };
    if (answer.status === "joined" && apply) answer = apply() ?? answer;
    if (answer.status === "joined" && !row.join_only) rememberCompletion(cfg, {...answer, origin:row.origin, connectionRequest:row.connectionRequest});
    if (answer.status === "joined" && row.connectionRequest && row.received?.personal_history) {
      rememberPersonal(cfg, {...answer, origin:row.origin}, row.received.personal_history,
        row.received.key_reused ? cfg.key : row.received.key);
    }
    if (!active() || answer.status === "joined") return { done: true };
    if (answer.status === "awaiting_confirmation") return { done: false };
    if (answer.status === "unverified" && !row.received) return { done: false, backoff: true };
    if (answer.status === "pending_approval" || answer.status === "unverified") {
      keepApplication(cfg, { ...row, lastStatus: answer.status });
      return { done: true };
    }
    return { done: true, failure: answer.status === "needs_confirmation" ? "select" : answer.status };
  });
}
