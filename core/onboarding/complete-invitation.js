// The transport only submits the requested attempt. Decisions to recover,
// retain the receipt, switch or persist a verified identity live here.
import { createHmac, randomBytes } from "node:crypto";
import { createClient } from "#everos/memory-client";
import { loadConfig, normalizeUrl, overrides } from "#everos/configuration";
import { label, credentialStatus, ownerHint, projectAccess, keyLimit } from "#everos/identity";
import { startPairing } from "./start-pairing.js";
import { JoinBlockedError } from "./join-transaction.js";
import { deviceName, gitUserName, gitUserEmail, readProfiles, writeClientConfig } from "#everos/local-identity";
import { exchangeInvitation, savedIdentity } from "#everos/exchange";
import { afterJoin, useChinese } from "../connection/connection-summary.js";
import { markOlderImports } from "../history/history-owner.js";
import { applicationNotice, applicationResult, digest, findApplication, holdForVerification, keepApplication, rememberCompletion, rememberPersonal, matchesReceipt, receiptFields } from "./pending-join.js";

// A local receipt can identify the same one-time code, never authorize a key.
function deviceReceipt(key, code) {
  return createHmac("sha256", key).update(code).digest("hex");
}

const bootstrapChoice = "EverOS: this invitation may change your current identity. Nothing was redeemed. Keep this connection or choose a separate connection for this assistant.";
const rejectedKey = "EverOS: your saved key was rejected. Nothing was redeemed. Reconnect with a fresh personal connection code for the original identity, then retry the invitation. To switch, ask to open saved connections.";
export const pendingApproval = "EverOS: waiting for admin approval. Your existing request is still pending. No new request was sent. Do not apply again.";

export function existingRequest(previous) {
  const status = previous.lastStatus ?? "pending_approval";
  return { ok: true, pending: true, data: applicationResult(previous, status),
    message: status === "pending_approval" ? pendingApproval : applicationNotice([{ status }], false) };
}

// Only an explicit refusal proves a write failed. For an interrupted response,
// preserve the recovery proof and tell the assistant to read, never replay.
const uncertain = "EverOS: the submission result is unknown. Check the original request with everos_status. Do not resubmit.";

async function checkSavedIdentity(config, target, fetchImpl, signal, service) {
  let subject = config.subject;
  // Flat client.json files and environment keys may not carry a subject.
  if (!subject) {
    const saved = await savedIdentity(target, config.key, fetchImpl, signal);
    if (saved.failure === "rejected") return rejectedKey;
    if (saved.failure === "pending_approval") return pendingApproval;
    if (saved.failure === "management") return ownerHint;
    subject = saved.subject;
  }
  if (!subject) return "EverOS: unable to verify your current identity. Nothing was redeemed. Check the connection and retry.";
  if (!service.canReuseSubject(subject)) return bootstrapChoice;
  return null;
}

export async function redeemCode({ transaction, origin, recovering = false, preview, supportsApplication, targetUrl, activation, decision, service, device, code, invitation, config, env, force, name, email, cwd, fetchImpl, signal }) {
  const { profiles } = readProfiles(config.clientConfig);
  const savedProfile = profiles[config.profile];
  const savedUrl = savedProfile?.url ? normalizeUrl(savedProfile.url) : null;
  if (savedUrl && savedProfile?.key && savedUrl !== targetUrl && !force) {
    return {
      ok: false,
      message: `EverOS: already connected to ${savedUrl}. This invitation is for ${targetUrl}. Refusing to overwrite silently. Ask your assistant to open saved connections or start a separate connection.`,
    };
  }
  if (service.checkExisting && !device && config.key && normalizeUrl(config.url) === targetUrl) {
    const problem = await checkSavedIdentity(config, targetUrl, fetchImpl, signal, service);
    if (problem) return { ok: false, message: problem, switchRequired: problem === bootstrapChoice };
  }
  const savedDevice = device && config.key && config.key === savedProfile?.key && savedUrl === targetUrl;
  let verified;
  const onVerified = value => { verified = value; };
  if (savedDevice && savedProfile.device_receipt === deviceReceipt(config.key, code)) {
    const data = { subject_id: config.subject, space_id: config.spaceId, kind: "device", status: "joined", key_reused: true };
    const valid = await service.verify(data, device, config.key, fetchImpl, signal, onVerified);
    if (!valid) return { ok: false, message: "EverOS: could not verify the saved connection. No credentials were changed." };
    const { message } = await afterJoin({ ...config, fetchImpl }, signal, verified, { reused: true, zh: useChinese(config, env) });
    return { ok: true, data, message };
  }
  const profile = {};
  if (decision) {
    // Never infer name, email or personal memory from Git or model arguments
    // when the person already reviewed a form.
    if (decision.display_name) profile.display_name = decision.display_name;
    if (decision.outside_projects === true) profile.outside_projects = true;
  } else if (service.collectProfile && !device && !config.key) {
    const displayName = (name && String(name).trim()) || gitUserName(cwd, env);
    const resolvedEmail = (email && String(email).trim()) || gitUserEmail(cwd, env);
    if (displayName) profile.display_name = displayName;
    if (resolvedEmail) profile.email = resolvedEmail;
  }
  let sentAuth = false;
  let recover = recovering;
  if (
    config.url &&
    config.key &&
    // A device grant can reconnect an existing bootstrap identity.
    (device || service.canReuseSubject(config.subject)) &&
    normalizeUrl(config.url) === targetUrl
  ) {
    sentAuth = true;
  }
  if (service.requiresPairing(device) && !sentAuth) {
    if (invitation) return startPairing(invitation, config, env, fetchImpl, signal, {}, targetUrl);
    return { ok: false, message: "EverOS: connect to the intended identity first, or open the project invitation in your browser." };
  }
  if (preview && !config.isCurrent?.()) throw new JoinBlockedError("changed");
  // Reserve a private recovery receipt before the one non-idempotent write.
  // Lost replies are checked by proof, never by anonymous resubmission.
  const proof = !sentAuth && supportsApplication ? randomBytes(32).toString("hex") : null;
  const commit = run => transaction.commit(Boolean(preview), run);
  const submit = () => commit(async () => {
    const previous = !device && findApplication(config, targetUrl, code);
    if (previous) return { previous };
    if (proof) keepApplication(config, { ...preview, proof, lastStatus: "unverified" });
    let result;
    try {
      result = await exchangeInvitation({
        target: targetUrl, service, code, device, profile, preview, supportsApplication,
        proofHash: proof && digest(proof), deviceName: deviceName(), protect: config.key,
        key: sentAuth ? config.key : null, fetchImpl, signal,
      });
    } catch (error) {
      const reason = error?.cause?.code ?? error?.name ?? "network error";
      return { problem: "transport", reason: preview
        ? uncertain
        : `EverOS: cannot reach ${targetUrl} (${reason}). Check the network or VPN. A loopback address must be reachable on this computer.` };
    }
    if (proof && result.problem && result.definitive) keepApplication(config, preview, true);
    if (preview && result.problem && result.definitive === false) return { problem:"transport", reason:uncertain };
    if (proof && !result.problem && result.data?.key && !result.data.key_reused &&
        result.data.subject_id && matchesReceipt(preview, result.data) && service.validateReply(result.data, false)) {
      // Keep background status checks from claiming the same proof while /me runs.
      holdForVerification(config, { ...preview, proof, lastStatus: "unverified" });
    }
    return result;
  });
  let reply = await submit();
  if (reply.problem === "rejected" && sentAuth) {
    if (!preview && invitation && service.requiresPairing(device)) return startPairing(invitation, config, env, fetchImpl, signal, {}, targetUrl);
    if (device && await credentialStatus(config, targetUrl, fetchImpl, signal) !== "rejected") {
      return { ok: false, message: "The service could not confirm that your original credential expired. Nothing was replaced." };
    }
    recover = device;
    // Only a personal code identifies its owner. Anonymous retry of a
    // multi-use invitation would create a second person.
    if (!device && !force) return { ok: false, message: rejectedKey };
    sentAuth = false;
    reply = await submit();
  }
  if (reply.previous) return existingRequest(reply.previous);
  if (reply.problem) {
    const { problem } = reply;
    if (problem === "changed") {
      return { ok: false, message: "EverOS: the invitation target changed. Nothing was submitted." };
    }
    if (problem === "limit") return { ok: false, reason: "key_limit", message: keyLimit };
    if (device && sentAuth && reply.problem === "other_person") {
      return { ok: false, switchRequired: true, message: "This connection code belongs to another person on " + targetUrl +
        ". The current identity is unchanged. Choose a separate connection for this assistant only if you recognize the other identity." };
    }
    if (problem === "verify_rejected_key") {
      if (await credentialStatus(config, targetUrl, fetchImpl, signal) === "rejected") {
        return redeemCode({ transaction, origin, targetUrl, activation, decision, service, device, code, invitation,
          config: { ...config, key: null }, env, force, name, email, cwd, fetchImpl, signal, recovering: true });
      }
      return { ok: false, switchRequired: true, message: "EverOS: the saved connection is unavailable or belongs to another identity or service. Check the target. Choose whether to reconnect this assistant only. Your original connection was kept." };
    }
    if (problem === "invalid_grant") {
      return { ok: false, message: "EverOS: this code is no longer valid. Your saved connection was not changed." };
    }
    if (sentAuth && reply.problem === "pending") {
      return { ok: false, reason: "pending_approval", message: pendingApproval };
    }
    if (problem === "sign_in") {
      return startPairing(invitation, config, env, fetchImpl, signal, {}, targetUrl);
    }
    if (service.checkExisting && sentAuth && problem === "unavailable") {
      // A flat profile may lack subject metadata. This read can explain a
      // refused code, but it must never authorize or persist a connection.
      const identity = await createClient({ url: targetUrl, key: config.key, fetchImpl }).identity(signal).catch(() => null);
      const who = identity?.subject?.id;
      if (who && (!config.subject || who === config.subject) && (!config.spaceId || config.spaceId === identity.space_id)) {
        return { ok: false, message: "EverOS: your existing identity is still connected, but the code was not accepted. Check project access or request a fresh code." };
      }
    }
    if (!sentAuth && problem === "unavailable") {
      return { ok: false, message: "EverOS: invitation unavailable. Already joined in a browser? Open Settings → Assistant connections there and request a personal connection code. Otherwise request a new invitation." };
    }
    return { ok: false, message: reply.reason };
  }
  const { data } = reply;
  if (!data || (data.key_reused ? !sentAuth : !data.key) || !service.validateReply(data, sentAuth)) {
    return { ok: false, message: preview ? uncertain :
      `EverOS: unexpected redeem response from ${targetUrl}. Credentials were not saved. Check the original request before retrying.` };
  }
  if (preview && (!matchesReceipt(preview, data) || !data.subject_id || Boolean(data.key_reused) !== sentAuth ||
      (data.key_reused && data.key))) {
    return { ok: false, message: "EverOS: could not verify the target and identity. No credentials were changed." };
  }
  if (data.status === "denied" || data.status === "rejected" || data.status === "revoked") {
    return { ok: false, message: "EverOS: the project request was denied. Your existing connection is unchanged." };
  }
  return applyReceipt({ transaction, origin, data, targetUrl, device, code, preview, proof, service, config, env, activation,
    savedProfile, savedDevice, recover, signal, fetchImpl });
}

async function applyReceipt({ transaction, origin, data, targetUrl, device, code, preview, proof, service, config, env, activation,
  savedProfile, savedDevice, recover, signal, fetchImpl }) {
  const deliver = run => transaction.commit(Boolean(preview), run, { submitted: true });
  let verified;
  const onVerified = value => { verified = value; };
  const status = service.status(data, device);
  const pending = status === "pending_approval";
  const row = { server: targetUrl, context: digest(code), ...service.binding, join_only: preview?.join_only, ...receiptFields(data),
    project_name: preview?.project_name ?? label(data.project_name), proof, origin: preview?.origin ?? origin };
  if (status !== "joined" && !pending) {
    return { ok: false, message: "EverOS: unrecognized invitation status. Check access before retrying." };
  }
  // Validate personal connections before touching the existing profile.
  // Legacy invitations (including pending_approval) keep their original flow.
  if (service.requiresProof(device, data) || (preview && !pending)) {
    const key = data.key_reused ? config.key : data.key;
    const valid = await service.verify(data, device, key, fetchImpl, signal, onVerified);
    if (!valid || (preview && !pending && !projectAccess(verified, data.project_id))) {
      if (preview && !device) {
        await deliver(() =>
          keepApplication(config, { ...row, candidate: data.key || undefined, lastStatus: "unverified" }));
      }
      return { ok: false, message: "EverOS: identity or project access could not be verified. Check the original request. The current connection is unchanged." };
    }
  }
  const envOverrideNote = overrides(env).notice
    ? " Note: EVEROS_URL/EVEROS_KEY in your environment overrides client.json until unset."
    : "";
  const zh = useChinese(config, env);
  const isDevice = data.kind === "device";
  const hasProject = Boolean(data.project_id);
  const saved = await deliver(() => {
    if (proof && findApplication(config, targetUrl, code)?.proof !== proof) {
      return { ok: false, message: "The application changed. Check the original request." };
    }
    // A new code may authorize a key we already hold. Refresh only the exact
    // saved profile, never migrate a legacy file or persist an environment key.
    const refresh = data.key_reused && savedDevice && config.clientConfig === config.globalFile &&
      !overrides(env).key && savedProfile.url === targetUrl &&
      (!savedProfile.subject || savedProfile.subject === data.subject_id) &&
      (!savedProfile.space_id || savedProfile.space_id === data.space_id);
    let savedName;
    // An applicant switching services keeps their previous identity until
    // approval. A first installation may share the disabled key locally.
    const hold = pending && config.independent && !data.key_reused;
    if ((!data.key_reused && data.key && !hold) || refresh) {
      const key = refresh ? config.key : data.key;
      try {
        savedName = writeClientConfig(config.clientConfig, {
          url: targetUrl,
          key,
          subject: data.subject_id ?? null,
          profile: config.profile, spaceId: data.space_id,
          deviceReceipt: device ? deviceReceipt(key, code) : undefined,
          assistant: config.assistant, independent: config.independent, recover,
          expected: config.profileSnapshot, authorized: true, globalFile: config.globalFile,
          env,
        });
      } catch (error) {
        return {
          ok: false,
          message: `EverOS: code redeemed, but could not write ${config.globalFile ?? config.clientConfig}: ${error.message}. Credentials were not saved — fix directory permissions, generate a fresh code, and retry.`,
        };
      }
    }
    if (recover && savedName && savedName !== config.profile) {
      return { ok: false, message: "EverOS: verified a different identity. Your old default was kept. Ask your assistant to open saved connections and choose where to use this one." };
    }
    if (recover && savedName && verified && savedProfile?.key) {
      try { markOlderImports({ ...config, key: savedProfile.key }, verified); }
      catch { /* An unreadable old checkpoint stays unavailable for this key. */ }
    }
    if (pending) {
      const current = savedName ? loadConfig(env, { assistant: config.assistant }) : config;
      if (savedName && (current.url !== targetUrl || current.key !== data.key)) {
        return { ok: false, message: "EverOS: your identity changed. Check your saved application." };
      }
      keepApplication(current, { ...row, candidate: hold ? data.key : undefined });
      const note = data.key_reused || hold
        ? (zh ? "原有连接和记忆范围保持不变。" : "Your existing access is unchanged.")
        : (zh ? "批准前不会自动记录。" : "Automatic memory stays off until approval.");
      return {
        ok: true, pending: true,
        data: { ...applicationResult(row, "pending_approval"), key_reused: Boolean(data.key_reused), kind: data.kind ?? "team_link" },
        message: (zh ? `已提交${hasProject ? "项目" : ""}申请，正在等待管理员审批。无需回报审批结果或重复提交。` :
          `EverOS: request sent${hasProject ? " for the project" : ""}. Waiting for admin approval. No need to report approval or resubmit. `) + note + envOverrideNote,
      };
    }
    if (proof) keepApplication(config, row, true);
    if (device && isDevice && data.personal_history) {
      rememberPersonal(config,row,data.personal_history,data.key_reused ? config.key : data.key);
    }
    if ((preview || (device && isDevice)) && !row.join_only && hasProject) {
      // Only a verified new application may unlock a later introduction.
      // A repeated preview of existing membership never comes through here.
      try { rememberCompletion(config, row); }
      catch { /* Joining succeeded. Missing a welcome is safer than retrying. */ }
    }
    return { savedName };
  });
  if ("ok" in saved) return saved;
  const { savedName } = saved;
  const { verified: confirmed, scope, message } = await afterJoin({
    url: targetUrl, key: data.key_reused ? config.key : data.key, fetchImpl,
    subject: data.subject_id, spaceId: data.space_id,
  }, signal, verified, { zh, reused: data.key_reused, joinedProject: data.project_id });
  // Legacy invitation endpoints issue a credential before the first identity
  // check. Keep it for recovery, but never tell the review page it is ready.
  if (!confirmed) return { ok: false, message };
  const recovery = savedName && (config.independent || (savedName !== config.profile && savedProfile))
    ? (zh ? " 仅此助手使用。其他助手保持不变。"
      : " Only this assistant changed. Other assistants are unchanged.") : "";
  return {
    ok: true,
    data: { ...applicationResult(row, status, projectAccess(verified, data.project_id) || data.access), automatic_memory: scope, key_reused: Boolean(data.key_reused), kind: data.kind ?? (isDevice ? "device" : "named") },
    message: [message + recovery + envOverrideNote, activation].filter(Boolean).join("\n"),
  };
}
