import { isPublicInvitation, signInCommand } from "./input-format.js";
export { signInCommand };
export { containsPrivateInput, hasPermanentKey, isConnectionCode } from "./input-format.js";
export const invitationForAssistant = prompt => isPublicInvitation(prompt, isWorkspaceInvite);
import { normalizeUrl } from "#everos/configuration";
import { resolveAccess } from "../service.js";

const INVITE_PREFIX = "evr-inv-";
const CODE_LOWER_RE = /evr-inv-[a-z2-7]+/g;
const CODE_ANY_RE = /evr-inv-[a-z2-7]+/gi;
const BARE_SECRET_RE = /^[0-9a-f]{16,128}$/i;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Decode the `{u, s}` JSON payload inside an `evr-inv-...` code, or null. */
function decodeInvitePayload(code) {
  const c = String(code ?? "").trim();
  if (!c.toLowerCase().startsWith(INVITE_PREFIX)) return null;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of c.slice(INVITE_PREFIX.length).toUpperCase()) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract an `evr-inv-...` invite code from a bare code or pasted invitation text.
 * Checks lowercase matches first so flattened single-line pastes like
 * `evr-inv-<base32>Or open...` stop before the uppercase word.
 */
export function extractInviteCode(text) {
  const raw = String(text ?? "").trim();
  for (const re of [CODE_LOWER_RE, CODE_ANY_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const candidate = m[0].toLowerCase();
      if (decodeInvitePayload(candidate)?.s) return candidate;
    }
  }
  const fallback = /evr-inv-[a-z2-7]+/i.exec(raw);
  if (fallback) return fallback[0].toLowerCase();
  if (BARE_SECRET_RE.test(raw)) return raw;
  return null;
}

/** Decode the engine URL carried inside an `evr-inv-...` code; null for bare secrets or invalid codes. */
export function decodeInviteEngine(code) {
  const payload = decodeInvitePayload(code);
  return typeof payload?.u === "string" ? normalizeUrl(payload.u) : null;
}

// Workspace invitations must not be usable as a wrapper for a device grant.
export function isWorkspaceInvite(code) {
  const payload = decodeInvitePayload(code);
  return (!payload?.k || payload.k === "project") && typeof payload?.s === "string" && payload.s.length > 0 && Boolean(decodeInviteEngine(code));
}


// Canonical facts, independent of link syntax or how the server counts its codes.
export function resolveInvitation(raw, config, address, env) {
  const access = resolveAccess(raw, config, address, env, { decodeInvitePayload, decodeInviteEngine, extractInviteCode });
  if (access.ok === false) return access;
  return {
    ...access, signIn: access.pair === signInCommand, membershipOnly: access.pair?.length === 26,
    reviewSecret: access.source?.s ?? access.code,
  };
}
