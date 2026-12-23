import { credentialStatus, invitationPage, label, projectAccess, ownerHint } from "#everos/identity";
import { preview as memberPreview } from "#everos/website";
import { requestReview } from "#everos/review";
import { startPairing } from "./start-pairing.js";
import { JoinBlockedError } from "./join-transaction.js";
import { afterJoin, useChinese } from "../connection/connection-summary.js";
import { applicationResult, digest, findApplication, keepApplication, receiptFields } from "./pending-join.js";

// Only server-provided labels, never an invitation caption, can describe
// the decision. A preview is read-only, including for repeated submissions.
const unavailable = { ok: false, message: "EverOS: could not verify this invitation. Nothing was submitted." };
const mismatch = { ok: false, message: "EverOS: the service or project does not match the invitation. Nothing was submitted." };
const signIn = { ok: false, data: { status: "identity_required" },
  message: "EverOS: use your existing account on the invitation page. A name or email cannot verify identity. Nothing was submitted." };

export function receipt(status, projectId, verified) {
  if (status === "joined" && projectId && !projectAccess(verified, projectId)) return unavailable;
  switch (status) {
    case "available": return null;
    case "joined": return { ok: true, message: "EverOS: you have already joined. Your connection is unchanged." };
    case "pending_approval": return { ok: true, pending: true, message: "EverOS: waiting for administrator approval. No new request was sent." };
    case "rejected": return { ok: false, message: "EverOS: your previous request was declined. Nothing was submitted." };
    default: return unavailable;
  }
}

// Preview outside the join lock. The invitation request already expresses the
// intent to join. Only an actual identity decision, first workspace consent
// or an older service needs a separate interactive review.
export async function reviewInvitation({ config, access, expected, name, env, fetchImpl, signal, transaction }) {
  const { targetUrl: target, code, reviewSecret, service } = access;
  const inspect = expected.action === "inspect";
  const only = expected.action === "join_only";
  const zh = useChinese(config, env);
  const verified = {};
  if (!service.matchesAddress(expected)) return mismatch;
  if (!inspect && !config.isCurrent()) throw new JoinBlockedError("changed");
  if (config.key) {
    const auth = await credentialStatus(config, target, fetchImpl, signal, me => Object.assign(verified, me));
    if (auth === "management") return { ok: false, message: ownerHint };
    if (auth === "pending_approval") return receipt("pending_approval");
    if (auth === "rejected") return { ...signIn, message: zh
      ? "原密钥已失效。本次未申请加入，请用本人的一次性连接码恢复原身份。"
      : "The saved key was rejected. Nothing was redeemed. Use a personal connection code to restore the same account." };
    if (auth !== "verified") return unavailable;
    if (!inspect && !service.canReuseSubject(verified.subject.id)) return { ...signIn, switchRequired: true };
  }
  const preview = await service.preview(code, config.key, expected, verified, fetchImpl, signal);
  if (!inspect && !config.isCurrent()) throw new JoinBlockedError("changed");
  if (signal.aborted) return unavailable;
  if (expected.membership && (preview.kind !== "ready" || verified.subject?.id !== expected.membership.subject ||
      !matchesMembership(preview.data, expected.membership))) return mismatch;
  if (preview.kind === "sign_in") {
    return inspect ? signIn : startPairing(code, config, env, fetchImpl, signal, expected, target);
  }
  if (preview.kind === "mismatch") return mismatch;
  const legacy = preview.kind === "legacy";
  if (!legacy && preview.kind !== "ready") return unavailable;
  const { data } = preview;
  if (legacy && (inspect || expected.expectedProject)) return unavailable;
  if (inspect) {
    const project = label(data.project_name);
    const result = { ...applicationResult({ ...data, server: target }, data.status), require_approval: data.require_approval };
    Object.assign(result, preview.labels);
    const where = [preview.title, project].filter(Boolean).join(" · ");
    const rule = data.require_approval ? (zh ? "需要管理员审批" : "Approval required") : (zh ? "无需审批" : "No approval required");
    return { ok: true, data: result, message: zh ? where + "。" + rule + "。仅查看，未提交。" :
      where + ". " + rule + ". Preview only. Nothing submitted." };
  }
  if (only && !config.key) {
    return { ok: true, pending: true, data: { status: "web_only" },
      reviewUrl: invitationPage(service, target, code, expected),
      message: zh ? "请在邀请页加入。当前助手保持原样。" : "Join on the invitation page. This assistant stays unchanged." };
  }
  if (legacy) return requestReview(config, target, code, reviewSecret, env, verified.subject);
  const row = { server: target, ...preview.binding, context: digest(code), join_only: only, ...receiptFields(data),
    ...preview.labels, subject_id: verified.subject?.id, origin: expected.origin };
  if (data.status === "rejected") return receipt("rejected");
  if (data.status === "pending_approval") {
    if (!config.key) return signIn;
    await transaction.commit(true, () => {
      if (!findApplication(config, target, code)) keepApplication(config, row);
    });
    return { ...receipt("pending_approval"), data: applicationResult(row, "pending_approval") };
  }
  const role = projectAccess(verified, data.project_id);
  if (data.status === "joined" || role) {
    if (!config.key || (data.project_id && !role)) return unavailable;
    const summary = await afterJoin({ ...config, fetchImpl }, signal, verified, { reused: true, zh, joinedProject: data.project_id });
    if (!summary.verified) return unavailable;
    return { ok: true, data: { ...applicationResult(row, "joined", role), key_reused: true,
      automatic_memory: summary.scope, kind: data.kind ?? "named" }, message: summary.message };
  }
  if (data.status !== "available" && data.status != null) return unavailable;
  if (data.requires_sign_in && !config.key) return requestReview(config, target, code, reviewSecret, env);
  if (!data.project_id) {
    return requestReview(config, target, code, reviewSecret, env, verified.subject);
  }
  if (data.needs_name && !config.key && !label(name)) {
    return { ok: false, data: { status: "needs_name", project_id: data.project_id, project_name: data.project_name },
      message: zh ? "你希望其他项目成员看到什么名字？" : "What display name should other project members see?" };
  }
  return { proceed: true, preview: row, identity: verified, supportsApplication: data.supports_application_status === true,
    decision: { display_name: data.needs_name && !config.key ? label(name) : null,
      use_all_writable_projects: !config.key && data.supports_all_writable_projects === true } };
}

// An older handler may have shown a named project before the plugin was
// updated. Bind that choice to the exact identity and current preview.
function matchesMembership(data, project) {
  return data?.project_id === project.id && data.project_name === project.name &&
    data.require_approval === project.approval && data.status === "available";
}

// A membership-only review cannot authorize an additional project.
export async function reviewMember(config, target, code, active, signal, project) {
  const data = await memberPreview(config, target, code, signal);
  if (!active()) throw Error();
  if (project) {
    if (!matchesMembership(data, project)) throw Error();
    return { approval: project.approval, project: project.name };
  }
  if (data.project_name != null || data.project_id) throw Error();
  if (!data.legacy && data.status !== undefined && data.status !== "available") {
    return { result: receipt(data.status) };
  }
  return { approval: data.require_approval === true, legacy: data.legacy === true };
}
