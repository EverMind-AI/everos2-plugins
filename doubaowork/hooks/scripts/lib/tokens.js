import { inflateSync } from "node:zlib";

const TOKEN_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\u3000-\u303f\uff00-\uffef]|[A-Za-z]+|[0-9]+|\r?\n|[ \t]+|[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+|[\s\S]/gu;

function isSimpleLatinWord(tok) {
  for (let i = 1; i < tok.length; i += 1) {
    const c = tok.charCodeAt(i);
    if (c < 0x61 || c > 0x7a) return false;
  }
  return true;
}

function countCaseTransitions(tok) {
  let n = 0;
  for (let i = 1; i < tok.length; i += 1) {
    const prev = tok.charCodeAt(i - 1);
    const cur = tok.charCodeAt(i);
    if (prev >= 0x61 && prev <= 0x7a && cur >= 0x41 && cur <= 0x5a) n += 1;
  }
  return n;
}

function isSpaceMergeableNext(code) {
  return (
    (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x21 && code <= 0x2f)
    || (code >= 0x3a && code <= 0x40)
    || (code >= 0x5b && code <= 0x60)
    || (code >= 0x7b && code <= 0x7e)
  );
}

/** Preserve the original history window independently of the display budget. */
export function estimateHistoryTokens(text) {
  const s = String(text ?? "");
  if (!s) return 0;
  const parts = s.match(TOKEN_RE);
  if (!parts) return 0;

  let total = 0;
  const n = parts.length;
  for (let i = 0; i < n; i += 1) {
    const tok = parts[i];
    const o = tok.charCodeAt(0);
    if ((o >= 0x41 && o <= 0x5a) || (o >= 0x61 && o <= 0x7a)) {
      if (tok.length <= 1 || isSimpleLatinWord(tok)) {
        // 1..2 -> 1, 3..5 -> 2, 6..7 -> 3: covers multi-token technical package
        // names such as nginx, zstd, grpc, glib, clang, tmux, psql, brotli.
        total += Math.ceil(tok.length / 2.5);
      } else {
        total += Math.max(Math.ceil(tok.length * 0.72), 1 + countCaseTransitions(tok));
      }
    } else if (o >= 0x30 && o <= 0x39) {
      total += Math.ceil(tok.length / 2);
    } else if (o === 0x0a || o === 0x0d) {
      total += 1;
    } else if (o === 0x20 || o === 0x09) {
      const nextCode = i + 1 < n ? parts[i + 1].charCodeAt(0) : 0;
      if (tok.length === 1 && isSpaceMergeableNext(nextCode)) {
        // Merges into following ASCII word or punctuation token in BPE.
      } else if (tok.length === 1) {
        total += 1;
      } else {
        total += Math.ceil(tok.length / 3);
      }
    } else if (o >= 0x21 && o <= 0x7e) {
      total += Math.max(1, Math.ceil(tok.length * 0.75));
    } else if ((o >= 0x3400 && o <= 0x4dbf) || (o >= 0xf900 && o <= 0xfaff)) {
      total += 2.5;
    } else if (
      (o >= 0x3040 && o <= 0x30ff)
      || (o >= 0x4e00 && o <= 0x9fff)
      || (o >= 0xac00 && o <= 0xd7af)
      || (o >= 0x3000 && o <= 0x303f)
      || (o >= 0xff00 && o <= 0xffef)
    ) {
      // History intentionally keeps the full two-token charge.
      total += 2;
    } else {
      // Byte-level BPE upper bound for arbitrary non-ASCII (emoji, Cyrillic, etc.).
      total += Buffer.byteLength(tok, "utf8");
    }
  }
  return Math.ceil(total);
}

/**
 * Rendering costs, in twelfths of a token to avoid rounding every word.
 * Charge non-ASCII BMP characters their larger isolated cost under o200k
 * and cl100k. Four 2-bit costs (minus one) per byte, low bits first.
 * Regenerate with scripts/injection_costs.py. No vocabulary or runtime downloads.
 */
const BMP_COSTS = inflateSync(Buffer.from(
  "eNrtW9mt2zoQlQHrXwQ8TbgKGxD/NcCwiLiUlJC/BIhhucpHaiVH3OQteTciElzI5npmP5SLIt5IKSX1//5pVxQHPFelPHSP" +
  "p6IRQmGlBCgFqjF9SaHQzwIBUMlaDQ31f1KhJtgzOn9irVHZrdhVRVUU6GyjO1u1L4q9EuOZUaq3tqrCulan8bHbD3Srn9Su" +
  "OJUnd3sjJmD3f1Vr7+EW+27sIifh1lrYTdkYsXsbmY2XWk3wlfu/OrtpF/tm3c3m8L3SXTf/+VArKHb1TpRYVI2qDk1Uvgz/" +
  "S2r+lACz+7ft7/v9el87f15r87r9iI1sH53VN659/2EeOOIDsyvu7F5s/4nvLz9ehMuaZV+4UMZO2iega5MjpwgpdFgFHSZA" +
  "dE0HWIEh+2vX6AfUVXM61Vo39to98yZtBz7729HtXiOqNQfeiL9IjX3G/h9pnvX5xFf7o5MvJ3FiHFm5T3dScAOAEyLn4D4k" +
  "ISn7X5sRXK1TXPSf2//c/lPx//32f3+r/VtQviUCnVRZNJYGyXpfiaISOiUuTb52pqIyXqHc78VBFFCVhaoKea7ETqs50MP5" +
  "xIs89qqRl+w5v0z8Dx56sP8t/v/b9r/uqFePFn0w///QUTf73+z/U/ZPsDuDYc1I6ozPRNqqzxHHpFhCrUinjAcg86AjsTTd" +
  "AXXMLgH7RLO2ArhC/SkNz9CnmwvSxYyTHr6COMfkqf8hFt9hHKq3IMouv23ClEjZ76I7htAQhPgTgMZOcpGxLaV1eDOLmA4/" +
  "nhLGeTTGiAY/jWUHqaIT9jgf5kqGRgiQp8iYSrYly++X+dAlz/5vXl0aziHJrR6g59fkYnf3+5HnZzJECLjMKCSYgwGhg4Zc" +
  "yo5ZQ7a4ngG/M5vg5U9GIGnX5P/dvjpTmSpn8yA7oCSyk6CBDMZ9T3WaRT9jNJ+9rK7/JzzP/VbKJaIzfnVvvJ1mSr+y1YNx" +
  "EyM55bh3YzhgFZ/oinY6KixkDq7933r7X1on2AN1z9/BsHP149FIW4vB3oWkhSDcDWCAbpYWYpIpNy3l2YbqF87r8vrfwUFi" +
  "ac/eOWGYhmLPBPSfEE4ylWBhKAMGGKDU9b9mkGhNlvMZAwMMnAIFWWp7FaBFVy4vStR3fJnc+P/rQftnx5ngKxsPgBYmrg7N" +
  "eEoXFeRD5wdfHGBxFjLIGQzbv3rgwufZBIirnxv/f91D/B8O6D9i/y6EpGzv+yz/bykBeCUml/ix/D/K/9meC4Ut8JG/u64q" +
  "5BaulYIqI42Dwf5YENaHS9DgzDc/w+vLjPuklnldmdJac/92nnp0bu+sgj5Pem3MzEJW30H3yGNQffwAfyxP+S/wwOr2Pk79" +
  "6yD+rV9xu8+/ZfP/Q6JgfBdoL3OIwcR8oYydV/gS2nyHg56DRe0/O1EeNi6fvGjllpfTf439p68dF/Z/fOr+oV1bnq6r/2fp" +
  "UxboifWPyKSM9VDy2W8FhH2FL/9K5v/eucj4Aim7NFCXKrogELqmDurg2pcEYKf6Vwto4aqCQ7z4BeV7zCJ3LOM5jKsLZnSN" +
  "quQo4abrMhW/scRTepyEz/5/xu1fVrjQn8fv/2P23uZH3jbE/1mQ+FzRUIdjJFhBYDCdLV0Bm6+geWLPCyPJ9MAJxDH7P94T" +
  "/hB7fca+Wnnk/ZIL15xQx2tYnp4ryttfcv93+Tj/z31TavUXvq+z8f8b///l+H+iyeWG0mCyntGNfoo4/8eHx+MVOQtT1L9e" +
  "8oX7QqQ5EqH6Pys+XNdLbFoefVJBdWNzJOs78mV3RJH83yc/ooDgMvL/T9r/LZLLUyThbSL1MaXrZ5pxpfDdko//X/RkDFw8" +
  "/78lIUoVukt9oejL5yn+nw/n9f9i/dvfdf/PjQQHLtunS+gXMaXzj1t6fUcX1PSSdPsGGFbF/9bnXwIKRuwPRYKND11Kodv5" +
  "pZnDN0/NYMzI4tEQ/4d6eJrZkUqb61/y308ntvk/Hf/X8IEGpbX3f8H79ED+z4X66fgfzF/c9//9akrr+f+s+G+tsFZ+j7jQ" +
  "BP+XwdfOZpji//0ZJ4Xr3xfzf1vb2lb/b/X/v1r/v2knX+b938DvR66b/W/2f99+//P07/8W79Ous/8jqsb8cLxU/M4/dYHZ" +
  "f4//AZvxm2c=",
  "base64",
));

// Frequent lowercase pairs in the calibration encodings (one mask per
// preceding letter). Charge opaque identifiers more than ordinary words.
const COMMON_PAIRS = [
  0x3febfee, 0x1064810, 0x00a4d95, 0x010403b, 0x1cebcfe, 0x00a4830,
  0x0024091, 0x00a4011, 0x2aefeff, 0x0040011, 0x00c0011, 0x1006919,
  0x10c8819, 0x108415d, 0x1fefcee, 0x08ec990, 0x0100800, 0x1124955,
  0x04cc0d4, 0x10ee199, 0x08ebd7f, 0x0004011, 0x0406091, 0x0080000,
  0x004b011, 0x0000011,
];

function wordUnits(word) {
  // A word starts a new unit at each capital or unusual adjacent pair.
  // Both costs are nondecreasing as the clipping search extends a prefix.
  let uncommon = 0;
  let prev = (word.charCodeAt(0) | 32) - 97;
  for (let i = 1; i < word.length; i++) {
    const code = word.charCodeAt(i);
    const next = (code | 32) - 97;
    if (code < 97 || !(COMMON_PAIRS[prev] & (1 << next))) uncommon++;
    prev = next;
  }
  return Math.max(12, word.length * 3, 10 * (1 + uncommon));
}

/** Monotone estimate for display clipping, not a model-specific token count. */
export function estimateTokens(text) {
  const parts = String(text ?? "").match(TOKEN_RE) ?? [];
  let units = 0;
  for (let i = 0; i < parts.length; i++) {
    const tok = parts[i];
    const c = tok.codePointAt(0);
    if (c > 0xffff) {
      units += 48;
    } else if (c >= 0x80) {
      const shift = (c & 3) * 2;
      units += 12 * (1 + ((BMP_COSTS[c >> 2] >> shift) & 3));
    } else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
      units += wordUnits(tok);
    } else if (c === 32 || c === 9) {
      if (tok.length === 1 && isSpaceMergeableNext(parts[i + 1]?.charCodeAt(0))) continue;
      units += 12 * Math.ceil(tok.length / 3);
    } else if (c >= 48 && c <= 57) {
      units += 12 * Math.ceil(tok.length / 3);
    } else {
      units += c === 13 ? 12 : Math.max(12, tok.length * 9);
    }
  }
  return Math.ceil(units / 12);
}

/** Avoid slicing in the middle of a UTF-16 surrogate pair. */
export function safeSliceEnd(s, end) {
  if (end <= 0) return 0;
  if (end >= s.length) return s.length;
  const code = s.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** Longest prefix of `text` whose `estimateTokens(prefix + suffix)` <= `maxTokens`. */
export function clipToTokens(text, maxTokens, suffix = "\u2026") {
  const s = String(text ?? "");
  if (maxTokens <= 0 || !s) return "";
  if (estimateTokens(s) <= maxTokens) return s;
  const suffixTokens = estimateTokens(suffix);
  if (suffixTokens >= maxTokens) return "";
  let low = 0;
  let high = s.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const end = safeSliceEnd(s, mid);
    if (estimateTokens(s.slice(0, end) + suffix) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const end = safeSliceEnd(s, low);
  const head = s.slice(0, end).trimEnd();
  return head ? `${head}${suffix}` : "";
}
