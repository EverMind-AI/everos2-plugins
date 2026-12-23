// Compatibility with a running client that first loaded its join handler
// before an update. Its old prompt session is not proof of user consent.
import { resolveInvitation } from "#everos/invitation";
import { credentialStatus } from "#everos/identity";
import { requestReview } from "#everos/review";
import { displayName, incompleteChoice, useChinese } from "../core/connection/connection-summary.js";
import { receipt } from "../core/onboarding/review-invitation.js";
import { redeemInvite } from "../core/onboarding/redeem-invite.js";

export async function reviewMembership({ config, target, code, member, switchPrompt,
    env = process.env, fetchImpl, signal = AbortSignal.timeout(15000) }) {
  const unavailable = { ok: false, message: "EverOS: reopen the original invitation. Nothing was submitted." };
  try {
    if (!config.key || !member?.id || config.url !== target ||
        config.needsApproval || config.profileError || !config.isCurrent()) return unavailable;
    const access = resolveInvitation(code, config, target, env);
    if (access.device || access.pair || access.targetUrl !== target || !access.service?.supportsMemberReview ||
        !access.service.canReuseSubject(member.id)) return unavailable;
    let me;
    const status = await credentialStatus(config, target, fetchImpl, signal, value => { me = value; });
    if (status !== "verified" || me.subject.id !== member.id) return unavailable;
    const preview = await access.service.preview(access.code, config.key, {}, me, fetchImpl, signal);
    if (signal.aborted || !config.isCurrent()) return unavailable;
    const page = project => requestReview(config, target, access.code, access.reviewSecret, env, me.subject, project);
    if (preview.kind === "legacy") return page();
    if (preview.kind !== "ready") return unavailable;
    const data = preview.data;
    if (data.status !== undefined && data.status !== "available") return receipt(data.status, data.project_id, me);
    if (!data.project_id) return page();
    const name = displayName({ name: data.project_name }, config.key);
    if (!name || data.status !== "available") return unavailable;
    const project = { id: data.project_id, name, subject: me.subject.id, approval: data.require_approval };
    // Never intercept the next chat message. A host without a trusted control
    // can use the existing private acceptance page instead.
    if (!switchPrompt) return page(project);
    const zh = useChinese(config, env);
    const account = displayName(me.subject, config.key) || (zh ? "当前身份" : "Current account");
    const question = target + " · " + name + " · " + account;
    const label = project.approval ? (zh ? "提交申请" : "Request access") : (zh ? "确认加入" : "Confirm join");
    const expires = Date.now() + 90000;
    const answer = await switchPrompt({ question, label, project: true });
    if (!config.isCurrent()) return unavailable;
    if (Date.now() >= expires) return incompleteChoice("timed_out", zh);
    if (answer === "browser") return page(project);
    if (answer !== "here") return incompleteChoice(answer, zh);
    return await redeemInvite({ config, rawCode: access.code, url: target, env, fetchImpl, review: true, expectedMembership: project });
  } catch { return unavailable; }
}
