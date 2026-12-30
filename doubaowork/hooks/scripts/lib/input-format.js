// Data formats only. No credentials, configuration, host APIs or I/O here.
// No connection messages in recall, history, memory or forwarded tools.
// Bare legacy secrets are indistinguishable from hashes outside a join call.
const CREDENTIAL_RE =
  /\/everos\/confirm\/|\/connect#(?:v1\.|approve=)|connection_request_id=[a-f0-9]{32}|\/join\/[a-z2-7]{26}(?![a-z0-9])|#pair=[a-z0-9-]+\.[a-f0-9]{64}|evr-inv-[a-z2-7]{16,}|evr-key-[a-z0-9_-]{24,}|evk_[a-z0-9_-]{8,}/i;
// Bare 26-char Cloud team codes are RFC4648 Base32: match all-uppercase or
// lowercase with at least one Base32 digit so ordinary 26-letter identifiers
// (camelCase / PascalCase / snake_case / English words) are never blocked.
const BARE_TEAM_CODE_RE =
  /(?:^|[^A-Za-z0-9_])(?:[A-Z2-7]{26}|(?=[a-z2-7]*[2-7])[a-z2-7]{26})(?![A-Za-z0-9_])/;
// Also keep a copied confirmation out of recall and transcript conversion
// when the copy is quoted and must never be executed as a command.
const PRIVATE_CONTROL =
  /(?:\beveros(?:[:-]| +)(?:web +[0-9]{6}|confirm +[a-f0-9]{8}|profile +add +here +[a-f0-9]{16,128})|(?:\bconfirm everos sign-in|确认登录\s*EverOS) +[0-9]{6})\b/i;
const ALL_PRIVATE_CONTROLS = new RegExp(PRIVATE_CONTROL.source, "gi");

export function includesCredential(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return CREDENTIAL_RE.test(text) || PRIVATE_CONTROL.test(text) || BARE_TEAM_CODE_RE.test(text)
    || /(?:\binvite\b|\u9080\u8bf7\u7801)["'\s:=]*[a-z2-7]{26}(?![a-z0-9])/i.test(text)
    // "code" and "join" also precede identifiers in normal programming questions.
    || /\b(?:[Jj][Oo][Ii][Nn]|[Cc][Oo][Dd][Ee])\b["'\s:=]*[a-z2-7]{26}(?![a-zA-Z0-9_])/.test(text);
}

// In truncated history even an incomplete credential must prevent a
// suggestion. Live traffic keeps the narrower, full-token check above.
export function includesCredentialFragment(text) {
  return includesCredential(text) || /evr-|evk[_-]/iu.test(text);
}

// Existing agents and saved prompts use this exact wire value.
// Tool instructions use a neutral action. Old clients and persisted requests
// still exchange the original wire value.
export const signInAction = "sign-in";
export const signInCommand = "cloud";

const CODE = /^evr-inv-[a-z2-7]{16,}$/i;
const KEY = /evk_[a-z0-9_-]{8,}|evr-key-[a-z0-9_-]{24,}/i;

export const isConnectionCode = value => typeof value === "string" && CODE.test(value);
export const hasPermanentKey = value => KEY.test(value);

export function isPublicInvitation(prompt, isWorkspaceInvite) {
  const text = String(prompt ?? "");
  if (text.length > 32768) return false;
  const entries = text.match(/https?:\/\/[^\s?#]+\/connect#v1\.(?:(?:dev|test)\.[\w-]+|prod|local|oss)\.(?:connect|invite)\.[\w-]+/g);
  if (entries) return entries.length === 1 && !containsPrivateInput(text.replace(entries[0], ""));
  let found = false;
  // Any embedded personal grant, unknown payload or control wins. No
  // matching on localized prose, pasted card formatting or imperative verbs.
  const rest = text.replace(/evr-inv-[a-z2-7]+|\/join\/[a-z2-7]{26}(?![a-z0-9])|\b(?:[A-Z2-7]{26}|(?=[a-z2-7]*[2-7])[a-z2-7]{26})\b/gi, value => {
    if (/^evr-inv-/i.test(value) && !isWorkspaceInvite(value)) return value;
    found = true;
    return " ";
  });
  return found && !containsPrivateInput(rest) && !KEY.test(text);
}

export function containsPrivateInput(prompt) {
  return includesCredential(prompt) || /evr-inv-[a-z2-7]+/i.test(prompt);
}

export function parseSetupText(text) {
  const single = singlePaste(text);
  if (!single) return null;
  return /[\r\n]/.test(single) ? card(single.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) : { input: single };
}

function singlePaste(text) {
  // A clipboard paste may be duplicated, with or without a line break.
  // Reduce only identical complete copies, never pick the first of two codes.
  const half = text.length / 2;
  if (Number.isInteger(half) && text.slice(half) === text.slice(0, half)) return text.slice(half);
  const codes = text.match(/evr-inv-[a-z2-7]+|\/join\/[a-z2-7]{26}(?![a-z0-9])/gi) ?? [];
  if (codes.length < 2) return text;
  if (new Set(codes).size !== 1) return "";
  const end = text.indexOf(codes[0]) + codes[0].length;
  const first = text.slice(0, end);
  let rest = text.slice(end).trim();
  while (rest.startsWith(first)) rest = rest.slice(first.length).trim();
  return rest ? "" : first;
}

// Only the legacy device card is a private protocol. Invitations are data.
function card(lines) {
  const [title, note] = lines;
  const device = /^Connect EverOS to (.+) on this device\. Use only (https?:\/\/\S+) as the EverOS service\.$/.exec(title);
  if (device && (lines.length === 4 || (lines.length === 5 && lines[2] === "Ask me to review and trust the EverOS hooks in /hooks.")) &&
      note.startsWith("Use the installed EverOS plugin’s everos_join tool with the one-time code below.") &&
      lines.at(-2).startsWith("Do not replace an existing connection without confirmation.") &&
      !includesCredential(lines.slice(0, -1)) && CODE.test(lines.at(-1))) {
    return { input: lines.at(-1), kind: "device", expected: device[2] };
  }
  return null;
}

const INVITE_CODE_RE = /(?:http:\/\/127\.0\.0\.1:\d+)?\/everos\/confirm\/[a-f0-9]+|\/connect#(?:v1\.|approve=)[\w.-]+|connection_request_id=[a-f0-9]{32}|evr-inv-[a-z2-7]+/gi;
const API_KEY_RE = /\bevk_[A-Za-z0-9_-]{8,}\b/g;
const BARE_HEX_CODE_RE = /("code"\s*:\s*")([0-9a-f]{32})(")/gi;

// Short fragments may not qualify as a credential, but must still be redacted.
export const redactInvitation = text => text.replace(INVITE_CODE_RE, "[redacted-invite-code]");

export function redactInviteCodes(text) {
  if (typeof text !== "string") return text;
  return redactInvitation(text)
    .replace(ALL_PRIVATE_CONTROLS, "[redacted-confirmation]")
    .replace(API_KEY_RE, "[redacted-api-key]")
    .replace(BARE_HEX_CODE_RE, "$1[redacted-invite-code]$3");
}

export function validReviewLink(dest, webOnly, agent, loopback) {
  const hash = new URLSearchParams(dest.hash.slice(1));
  const only = (...allowed) => [...hash.keys()].every(k =>
    allowed.includes(k) && hash.getAll(k).length === 1 && hash.get(k).length <= 256);
  const invite = /^\/join\/(?:[a-z2-7]{26}|evr-inv-[a-z2-7]+)$/i.test(dest.pathname);
  if (webOnly) {
    if (!(invite && only("target", "project")) &&
        !/^#invite=evr-inv-[a-z2-7]+$/i.test(dest.hash)) return false;
  } else {
    if (dest.pathname.endsWith("/connect") && /^#approve=[a-f0-9]{32}\.[a-f0-9]{64}$/.test(dest.hash)) return true;
    const pair = hash.get("pair") ?? "";
    if (hash.has("connection_request_id") &&
        (dest.pathname !== "/join/assistant" || !/^[a-f0-9]{32}$/.test(hash.get("connection_request_id")))) return false;
    if (!only("pair", "target", "project", "connection_request_id") || !pair.startsWith(agent + ".") ||
        !/^[a-z][a-z0-9-]{0,63}\.[a-f0-9]{64}(?:\.connected)?$/.test(pair) ||
        !(dest.pathname.endsWith("/plugins/join") ||
          (loopback && /^\/plugins\/(?:switch|accept|workspace)$/.test(dest.pathname)) ||
          invite || dest.pathname === "/join/assistant")) return false;
  }
  return true;
}

const INVITE_PREFIX = "evr-inv-";
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Decode the `{u, s}` JSON payload inside an `evr-inv-...` code, or null. */
export function decodeInvitePayload(code) {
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
