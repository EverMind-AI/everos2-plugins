// Wire objects are never returned as onboarding results. Do not drop a malformed
// assertion (e.g. an unexpected key on a preview) before the protocol checks it.
import { storedReceipt } from "../../compat/approval-binding.js";

const receipt = ["status", "kind", "request_id", "project_id", "project_name", "project_repo", "subject_id", "space_id", "access"];
const details = [...receipt, "legacy", "require_approval", "requires_sign_in", "needs_name",
  "supports_application_status"];
const grant = [...receipt, "connection_request_id", "space_name", "key", "key_reused", "switched"];
const decision = ["status", "display_name", "outside_projects", "device_code", "apply_invitation"];

function pick(record, fields) {
  if (!record || typeof record !== "object") return record;
  return Object.fromEntries(fields.filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]));
}

export const previewDetails = data => pick(data, details);
export const reviewDecision = data => pick(data, decision);

export function identityResult(value) {
  const result = pick(value, ["management", "is_owner", "is_team_admin", "subject", "projects", "space_id", "has_more", "next_cursor"]);
  if (result?.subject) result.subject = pick(result.subject, ["id", "name", "role", "created_at"]);
  if (Array.isArray(result?.projects)) {
    result.projects = result.projects.map(row => {
      const proj = pick(row, ["id", "name", "access", "archived_at"]);
      if (
        Array.isArray(row?.anchors)
        && row.anchors.every(a => a && typeof a === "object" && !Array.isArray(a)
          && typeof a.kind === "string" && typeof a.value === "string")
      ) {
        proj.anchors = row.anchors.map(a => pick(a, ["kind", "value"]));
      }
      return proj;
    });
  }
  if (value?.assistant_scope && typeof value.assistant_scope === "object" && !Array.isArray(value.assistant_scope)) {
    result.assistant_scope = pick(value.assistant_scope, ["outside_projects", "project_modes"]);
  }
  if (value?.session && typeof value.session === "object" && !Array.isArray(value.session)) {
    result.session = pick(value.session, ["status", "id", "project_id", "mode", "last_seq"]);
  }
  return result;
}

export const scopeResult = data => pick(data, ["outside_projects", "project_modes", "space_id"]);

export const recordingDecision = data => pick(data, ["pause", "pending_approval"]);

export function ownApplications(data) {
  if (!Array.isArray(data?.items)) return {};
  return { items: data.items.map(row => pick(row, ["id", "project_id", "status", "created_at", "decided_at"])) };
}

export const verifiedCallback = callback => callback && (me => callback(identityResult(me)));

export function approvalReader(service) {
  return {
    acceptsReceipt: row => service.acceptsReceipt(storedReceipt(row)),
    async progress(...args) {
      const { failure, data } = await service.progress(...args);
      return failure ? { failure } : { data: pick(data, receipt) };
    },
  };
}

export function grantResult(data) {
  const result = pick(data, grant);
  if (data?.personal_history) result.personal_history = pick(data.personal_history, ["authorized","space_id","subject_id"]);
  return result;
}

// Never give the caller the provider's claims client, transport response or
// arbitrary properties from an extensible service registration.
export function claimActions(claims) {
  if (!claims) return null;
  return Object.freeze({
    request(...args) {
      const input = claims.request(...args);
      return Object.freeze({
        ...pick(input, ["target", "available", "signIn", "membershipOnly", "project", "connectionRequest"]),
        matches: input.matches, invite: input.invite, url: input.url,
        membershipResult: (...params) => grantResult(input.membershipResult(...params)),
        async membership(...params) {
          const { data, differentTarget, expired } = await input.membership(...params);
          return { data: grantResult(data), differentTarget, ...(expired === true && { expired }) };
        },
      });
    },
    async receive(...args) {
      const { data, failure } = await claims.receive(...args);
      return failure ? { failure } : { data: grantResult(data) };
    },
    status: data => claims.status(data),
    verify: ({ onVerified, ...args }) => claims.verify({ ...args, onVerified: verifiedCallback(onVerified) }),
  });
}
