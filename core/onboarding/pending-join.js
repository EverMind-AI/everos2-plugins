// Durable approval receipts are private to the requesting assistant. Only a
// digest of the invitation is kept. A browser verifier proves the recipient,
// a submission proof can recover a receipt but can never mint a credential.
import { requestContext } from "#everos/invitation";
import { changedApplication } from "../connection/connection-policy.js";
import { matchesClaim } from "#everos/target";
import { createHash, randomBytes } from "node:crypto";
import { records, saveRecords } from "#everos/application-store";
export { savePrivate, discardApplications } from "#everos/application-store";
import { AGENT_NAME } from "../../ports/constants.js";
import { loadConfig, overrides } from "#everos/configuration";
import { credentialStatus, label, projectAccess, serviceFor } from "#everos/identity";
import { withJoinLock, write as writeProfile } from "#everos/profiles";

export const digest = value => createHash("sha256").update(value).digest("hex");
export const baseline = cfg => digest(JSON.stringify([cfg.clientConfig, cfg.profile, cfg.url, cfg.key, cfg.profileSnapshot]));
const same = (a, b) => a.context === b.context && a.server === b.server;

// A presentation marker is never a credential or proof of membership. It
// cannot be used to select a user or project. Recheck /me on each use.
function completionId({server, space_id, subject_id, project_id}) {
  if (!server || !subject_id || !project_id) return null;
  return digest(JSON.stringify([server, space_id ?? null, subject_id, project_id]));
}

export function hasIntroduction(config, row) {
  const id = completionId(row);
  if (!id || !config.clientConfig) return false;
  try { return records(config).some(r => r.completed === id && !r.introduced); }
  catch { return false; }
}

export function sessionOrigin(sessionId) {
  return typeof sessionId === "string" && /^[a-zA-Z0-9_:.~-]{1,256}$/.test(sessionId) &&
    !/^(?:unknown|default|undefined|null)$/i.test(sessionId)
    ? digest(sessionId) : undefined;
}

// Reuse the existing two-field receipt format, also understood by older
// assistants. The conversation digest is scoped to this exact completion.
const originId = (id, origin) => digest(JSON.stringify(["origin", id, origin]));
export function originalConversation(config, sessionId) {
  const origin = sessionOrigin(sessionId);
  const unrelated = () => false;
  if (!origin || !config.clientConfig) return unrelated;
  try {
    const saved = new Map(records(config).filter(r => r.completed).map(r => [r.completed,r.introduced]));
    return row => {
      const id = completionId(row);
      return id && saved.get(id) === false && saved.get(originId(id, origin)) === true;
    };
  } catch { return unrelated; }
}

// A receipt describes what happened in this conversation, never who has access.
function actionId(row, origin, action) {
  return digest(JSON.stringify(["action", row.server, row.space_id ?? null, row.subject_id,
    row.project_id ?? null, origin, action]));
}

export function connectionAction(config, row, sessionId) {
  const origin = sessionOrigin(sessionId);
  if (!origin || !config.clientConfig || !row.subject_id || !row.server) return;
  try {
    const items = records(config);
    return ["connected", "joined"].find(action =>
      items.some(item => item.completed === actionId(row, origin, action)));
  } catch { return; }
}

// Called under the cross-process join lock. Preserve the consumed bit even
// on an identical invitation or a lost browser acknowledgement.
export function rememberCompletion(config, row, introduce = false) {
  const id = completionId(row);
  if (!config.clientConfig) return false;
  const items = records(config);
  if (!introduce && row.server && row.space_id && row.subject_id && !row.project_id &&
      /^[a-f0-9]{64}$/.test(row.origin)) {
    const completed = actionId(row, row.origin, row.connectionRequest ? "connected" : "joined");
    if (!items.some(item => item.completed === completed)) {
      items.push({completed, introduced:true});
      saveRecords(config, items);
    }
    return true;
  }
  if (!id) return false;
  const known = items.find(r => r.completed === id);
  if (known && (known.introduced || !introduce)) return false;
  if (known) known.introduced = true;
  else {
    items.push({completed:id, introduced:introduce});
    if (!introduce && /^[a-f0-9]{64}$/.test(row.origin)) {
      items.push({completed:originId(id, row.origin), introduced:true});
      if (row.connectionRequest) items.push({completed:actionId(row, row.origin, "connected"), introduced:true});
    }
  }
  saveRecords(config, items);
  return true;
}

export function claimIntroduction(config, row) {
  return withJoinLock(config.globalFile ?? config.clientConfig, AbortSignal.timeout(2500), () => {
    if (!config.isCurrent?.() || row.server !== config.url) return false;
    return hasIntroduction(config, row) && rememberCompletion(config, row, true);
  });
}

// Do not hold the join lock during reads. Recheck the conversation under
// that lock, then reserve independent presentation and history receipts.
// An old introduced:true already covered both in previous releases.
export function claimWelcome(config, row, current, {present, history, personal}) {
  return withJoinLock(config.globalFile ?? config.clientConfig, AbortSignal.timeout(2500), () => {
    if (!config.isCurrent?.() || row.server !== config.url || !current()) return null;
    const id = completionId(row);
    const items = records(config);
    const marker = items.find(r => r.completed === id);
    if (!marker || marker.introduced) return null;
    const historyId = digest(JSON.stringify(["history", id]));
    const personalId = digest(JSON.stringify(["personal", id]));
    const offer = history && !items.some(r => r.completed === historyId);
    const prompt = personal && !items.some(r => r.completed === personalId);
    if (present) marker.introduced = true;
    else {
      if (offer) items.push({completed:historyId, introduced:true});
      if (prompt) items.push({completed:personalId, introduced:true});
    }
    if (present || offer || prompt) saveRecords(config, items);
    return {history:offer, personal:prompt};
  });
}

export function findApplication(cfg, server, code) {
  const key = { server, context: requestContext(code) };
  return records(cfg).find(row => same(row, key) && row.baseline === baseline(cfg));
}

// Callers hold the existing cross-process join lock. Changing revision lets
// another simultaneous trigger reuse our check instead of issuing a second one.
export function keepApplication(cfg, row, remove = false) {
  const remaining = records(cfg).filter(other => !same(row, other));
  if (!remove) remaining.push({ ...row, baseline: baseline(cfg), independent: Boolean(cfg.independent),
    revision: randomBytes(16).toString("hex") });
  saveRecords(cfg, remaining);
}

export function applicationResult(row, status, access) {
  const result = { status, server: row.server };
  for (const key of ["project_id", "project_name", "space_id", "subject_id"]) {
    if (label(row[key])) result[key] = label(row[key]);
  }
  if (access) result.access = access;
  return result;
}

// A local reminder has no authority. Only the status tool may verify an approval.
export function approvalReminder(config, sessionId, projectId) {
  const origin = sessionOrigin(sessionId);
  if (!origin || !config.clientConfig || config.needsApproval || config.profileError) return;
  try {
    const expected = baseline(config);
    const pending = records(config).filter(r => !r.completed && !r.join_only &&
      r.origin === origin && r.baseline === expected && (!projectId || r.project_id === projectId) &&
      (r.lastStatus === "pending_approval" || (!r.lastStatus && r.request_id)));
    if (pending.length !== 1 || !config.isCurrent?.()) return;
    return 'You own this pending request. At the next opportunity in this chat, even a general start of work, silently call everos_status(purpose="continue") before replying. Use welcome immediately if verified. If declined, say so and stop. Never resubmit, ask for a check-in or repeat a waiting notice.';
  } catch { return; }
}

// Progress belongs to the application. An existing key may still be valid for
// a different project, and a new applicant may not have received a key yet.
export function applicationNotice(progress, zh) {
  const notices = {
    pending_approval: ["申请正在等待管理员审批，无需重复申请。", "Waiting for administrator approval. No need to reapply."],
    awaiting_confirmation: ["请在 EverOS 页面确认账号和目标。", "Please confirm your account and destination in EverOS."],
    rejected: ["申请未获批准。", "The request was declined."],
    revoked: ["原申请已撤销或已失效。", "The request was revoked or expired."],
    needs_confirmation: ["还需核对原申请的身份和目标，请勿重复提交。", "Verify the identity and destination of the original request. Do not reapply."],
    unverified: ["暂时无法核实原申请，请稍后查进度，无需重复申请。", "Could not verify your request. Check progress later without reapplying."],
  };
  const messages = new Set(progress.filter(row => row.status !== "joined")
    .map(({status}) => (notices[status] ?? notices.unverified)[zh ? 0 : 1]));
  return [...messages].join(" ");
}

export function receiptFields(data) {
  return { project_id: data.project_id, project_name: label(data.project_name), request_id: data.request_id,
    subject_id: data.subject_id, space_id: data.space_id };
}

export function matchesReceipt(row, data) {
  return ["request_id", "project_id", "space_id", "subject_id"].every(k => !row[k] || data[k] === row[k]);
}

async function checkMembership(cfg, row, env, fetchImpl, signal, active, stage) {
  const service = serviceFor(cfg, row.server, env);
  const key = row.candidate || cfg.key;
  if (!service.acceptsReceipt(row) || (!row.candidate && cfg.key && cfg.url !== row.server)) {
    return applicationResult(row, "needs_confirmation");
  }
  // A recipient proof permits *read-only* recovery after the request body
  // reached the server but the response (including a new key) was lost.
  if (row.proof || (row.request_id && key)) {
    const { data, failure } = await service.progress(row, key, fetchImpl, signal);
    if (failure) return applicationResult(row, failure);
    if (!data || !matchesReceipt(row, data)) return applicationResult(row, "unverified");
    if (data.status === "rejected") return applicationResult(row, "rejected");
    if (data.status === "revoked") return applicationResult(row, "revoked");
    if (data.status === "pending_approval") return applicationResult(row, "pending_approval");
    if (data.status !== "joined") return applicationResult(row, "unverified");
    row = { ...row, ...receiptFields(data), project_name: label(data.project_name) ?? row.project_name };
  }
  if (!key || !row.subject_id) return applicationResult(row, "needs_confirmation");
  let identity;
  const status = await credentialStatus({ url: row.server, key, subject: row.subject_id, spaceId: row.space_id },
    row.server, fetchImpl, signal, me => { identity = me; });
  if (status === "pending_approval") return applicationResult(row, status);
  if (status === "rejected") return applicationResult(row, "revoked");
  if (status !== "verified") return applicationResult(row, "unverified");
  const access = projectAccess(identity, row.project_id);
  if (row.project_id && !access) return applicationResult(row, "unverified");
  if (!active()) return applicationResult(row, "needs_confirmation");
  if (row.candidate) {
    stage(() => { writeProfile(cfg.clientConfig, { url: row.server, key, subject: row.subject_id, spaceId: row.space_id,
      profile: cfg.profile, assistant: AGENT_NAME, independent: cfg.independent, authorized: true,
      expected: cfg.profileSnapshot, globalFile: cfg.globalFile, env }); });
  }
  return { ...applicationResult(row, "joined", access), changed: Boolean(row.candidate) };
}

// A revision reserves just one application. No file lock spans service I/O.
// A crashed process leaves the original proof recoverable after the deadline.
const checkWindow = 60000;

export function holdForVerification(cfg, row) {
  keepApplication(cfg, { ...row, check_until: Date.now() + checkWindow });
}

function beginCheck(config, record, env) {
  const rows = records(config);
  const row = rows.find(r => same(r, record));
  if (!row) return {};
  const now = Date.now();
  if (row.revision !== record.revision ||
      (row.check_until > now && row.check_until <= now + checkWindow)) {
    return { result: applicationResult(row, row.lastStatus ?? "pending_approval") };
  }
  const cfg = loadConfig(env, { independent: row.independent, readOnly: true });
  const blocked = { result: applicationResult(row, "needs_confirmation") };
  if (cfg.profileError || cfg.needsApproval || !cfg.isCurrent() ||
      (row.verifier && !matchesClaim(cfg, row, env))) return blocked;
  const verify = baseline(cfg) !== row.baseline;
  if (verify) {
    const fixed = overrides(env);
    if (fixed.key || fixed.address || fixed.profile) return blocked;
    const action = changedApplication(cfg, row);
    if (action !== "verify") {
      if (action === "remove") keepApplication(config, row, true);
      return blocked;
    }
  }
  row.revision = randomBytes(16).toString("hex");
  row.check_until = now + checkWindow;
  saveRecords(config, rows);
  return { cfg, row, verify };
}

async function recheck({config, env, fetchImpl, signal}, record, claim) {
  const locked = run => withJoinLock(config.globalFile ?? config.clientConfig, undefined, run);
  const { result, cfg, row, verify } = await locked(() =>
    signal.aborted ? { result: applicationResult(record, "unverified") } : beginCheck(config, record, env));
  if (!row) return result;
  const owns = other => same(other, row) && other.revision === row.revision;
  const current = () => cfg.isCurrent() && (!row.verifier || matchesClaim(cfg, row, env)) &&
    records(cfg).some(owns);
  // A consumed grant must survive a failed /me or a process exit. Persist it
  // privately, without promoting it to the selected connection.
  const checkpoint = () => locked(() => {
    if (!current()) return false;
    saveRecords(cfg, records(cfg).map(r => owns(r) ? row : r));
    return true;
  });
  let apply;
  const stage = write => { apply = write; };
  const unknown = applicationResult(row, "unverified");
  let answer = unknown;
  try {
    let verified = !verify;
    if (verify) {
      let identity;
      const status = await credentialStatus(cfg, row.server, fetchImpl, signal, me => { identity = me; });
      verified = status === "verified" && identity?.subject?.id === row.subject_id &&
        (identity.space_id ?? null) === (row.space_id ?? null);
    }
    if (verified && !signal.aborted && current()) {
      const check = row.verifier ? claim : checkMembership;
      answer = await check(cfg, row, env, fetchImpl, signal, current, stage, checkpoint);
    }
  } catch { answer = unknown; }

  return locked(() => {
    const rows = records(cfg);
    const saved = rows.find(owns);
    if (!saved) return unknown;
    delete saved.check_until;
    const valid = current();
    if (!valid || signal.aborted || answer.status === "needs_confirmation" ||
        (verify && answer === unknown)) {
      // Update the progress label only. Never rebase a failed rekey onto the
      // new credential or claim that a prior approval is still pending.
      if (valid) saved.lastStatus = signal.aborted ? "unverified" : answer.status;
      saveRecords(cfg, rows);
      return !valid ? applicationResult(row, "needs_confirmation") : signal.aborted ? unknown : answer;
    }
    delete row.check_until;
    if (answer.status === "joined" && apply) answer = apply() ?? answer;
    const terminal = !["pending_approval", "unverified", "awaiting_confirmation", "needs_confirmation"].includes(answer.status);
    keepApplication(cfg, { ...row, lastStatus: answer.status }, terminal);
    if (answer.status === "joined" && !row.join_only) rememberCompletion(cfg, {...answer, origin:row.origin, connectionRequest:row.connectionRequest});
    if (answer.status === "joined" && row.connectionRequest && row.received?.personal_history) {
      rememberPersonal(cfg, {...answer,origin:row.origin},row.received.personal_history,
        row.received.key_reused ? cfg.key : row.received.key);
    }
    return answer;
  });
}

// A normal message never polls. Only requests for this project are eligible.
export async function resumeTracked({ config, trigger, projectId, env = process.env, fetchImpl,
  signal = AbortSignal.timeout(15000) }, claim) {
  if (!["session_start", "status", "project_use"].includes(trigger) || (trigger === "project_use" && !projectId) ||
      !config?.clientConfig || config.assistant !== AGENT_NAME || config.profileError || config.needsApproval) return [];
  let pending;
  try { pending = records(config).filter(row => !row.completed && (!projectId || row.project_id === projectId)); }
  catch { return trigger === "project_use" ? [] : [{ status: "unverified" }]; }
  const results = [];
  for (const record of pending) {
    try {
      const result = await recheck({ config, env, fetchImpl, signal }, record, claim);
      if (result) results.push(result);
    } catch { results.push(applicationResult(record, "unverified")); }
  }
  return results;
}

// The browser worker can finish after everos_join returns. Retain only two
// digests: the one-time grant and its origin. A different installation,
// connection, person or conversation cannot start the import.
function personalId(config, row, key) {
  return digest(JSON.stringify(["first-personal", config.assistant, row.server,
    row.space_id ?? null, row.subject_id, key]));
}

export function rememberPersonal(config, row, grant, key) {
  if (!grant || grant.authorized !== true || row.project_id || row.join_only || !row.server ||
      !row.subject_id || row.subject_id !== grant.subject_id ||
      (row.space_id ?? null) !== (grant.space_id ?? null) || !key ||
      !/^[a-f0-9]{64}$/.test(row.origin)) return false;
  const id = personalId(config,row,key);
  const items = records(config);
  if (items.some(r => r.completed === id)) return false;
  items.push({completed:id, introduced:false}, {completed:originId(id,row.origin), introduced:true});
  saveRecords(config,items);
  return true;
}

export async function reservePersonal(config, sessionId) {
  const origin = sessionOrigin(sessionId);
  if (!origin || !config.subject || !config.key || !config.url || !config.isCurrent?.()) return false;
  const id = personalId(config,{server:config.url,space_id:config.spaceId,subject_id:config.subject},config.key);
  const active = entries => entries.some(r => r.completed === id && !r.introduced) &&
    entries.some(r => r.completed === originId(id,origin) && r.introduced);
  if (!active(records(config))) return false;
  return withJoinLock(config.globalFile ?? config.clientConfig, AbortSignal.timeout(2000), () => {
    const items = records(config);
    if (!config.isCurrent() || !active(items)) return false;
    items.find(r => r.completed === id).introduced = true;
    saveRecords(config,items);
    return true;
  });
}
