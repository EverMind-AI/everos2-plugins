import { sendHttp } from "#everos/http";
import { normalizeUrl } from "#everos/configuration";
import { includesCredential } from "./input-format.js";
import { sameIdentity, verifiedProjects } from "../../../core/connection/connection-policy.js";

// A pending OSS invite issues a disabled key. Its /me will return 403 until
// approval. Cloud project invitations never issue or replace credentials.
export async function verifyConnection({
  target, data, device, key, fetchImpl, signal, onVerified, projectClaim = false,
  // Keep the existing option for clients importing the standalone helper.
  cloud = false, requireSpace = cloud, requireReusedProjectKey = cloud,
}) {
  if (!key || !data.subject_id || (requireSpace && !data.space_id)) return false;
  if (device && (data.kind !== "device" || data.status !== "joined" || (data.project_id && !(requireSpace && projectClaim)))) return false;
  if (requireReusedProjectKey && !device && (!data.project_id || !data.key_reused || data.key || data.kind === "device")) return false;
  try {
    const response = await sendHttp(`${target}/api/v3/me`, {
      headers: { authorization: `Bearer ${key}` }, redirect: "error", signal,
    }, fetchImpl);
    if (!response.ok) return false;
    const me = (await response.json())?.data;
    const space = response.headers?.get?.("x-everos-space-id");
    if (!sameIdentity({ subject: data.subject_id, spaceId: data.space_id }, { ...me, space_id: space })) return false;
    if (projectClaim && !projectAccess(me, data.project_id)) return false;
    onVerified?.({ ...me, space_id: space });
    return true;
  } catch {
    return false;
  }
}

// These adapters consume only facts returned by a trusted service. Captions
// from an invitation can constrain the operation, never choose its target.
export function projectAccess(me, projectId) {
  if (!projectId || !verifiedProjects(me)) return null;
  const row = me.projects.find(p => p?.id === projectId && !p.archived_at);
  return ["admin", "member", "viewer"].includes(row?.access) ? row.access : null;
}

export function label(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 256 ||
      /[\p{Cc}\p{Cf}]/u.test(value) || includesCredential(value)) return null;
  return value.trim();
}

export function matchesTarget({ expectedProject, expectedTarget }, target, data, paired) {
  if (expectedProject && (!label(expectedProject) || label(expectedProject) !== label(data.project_name))) return false;
  if (!expectedTarget) return true;
  const hint = label(expectedTarget);
  if (!hint) return false;
  if (paired) return hint === label(data.space_name);
  if (/[?#@\s]/.test(hint)) return false;
  const expected = /^https?:\/\//i.test(hint) ? hint : new URL(target).protocol + "//" + hint;
  return normalizeUrl(expected) === target;
}

// A browser-only join never carries a challenge or an assistant verifier.
// The web app checks the expected labels against the signed-in preview.
export function invitationPage(service, target, code, expected, pair) {
  if (!(service.linkInvites ?? service.browserLogin)) return target + "/#invite=" + code;
  if (!service.web || !/^(?:assistant|[a-z2-7]{26}|evr-inv-[a-z2-7]+)$/i.test(code)) return null;
  const hash = new URLSearchParams();
  if (pair) hash.set("pair", pair);
  if (expected?.expectedTarget) hash.set("target", expected.expectedTarget);
  if (expected?.expectedProject) hash.set("project", expected.expectedProject);
  return new URL("/join/" + code, service.web).href + (hash.size ? "#" + hash : "");
}
