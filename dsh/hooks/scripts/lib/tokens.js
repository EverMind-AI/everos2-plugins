/** Dependency-free, conservative token estimates shared by search and rendering. */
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

/**
 * Zero-dependency monotone conservative token estimator calibrated against
 * `o200k_base` and `cl100k_base` BPE tokenizers across English prose,
 * technical package/identifier names, CJK/Kana/Hangul, code/XML, JSON, base64,
 * UUIDs, timestamps, and digit-heavy build numbers.
 *
 * This is a conservative estimated token budget (not an exact tokenizer, as the
 * plugin carries zero runtime dependencies; arbitrary random byte streams can
 * still exceed heuristic estimates without a full BPE merge table).
 */
export function estimateTokens(text) {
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
      // 2.0 covers rare technical/chemistry BMP CJK terms (~1.8-2.0 tok/char in o200k/cl100k).
      total += 2;
    } else {
      // Byte-level BPE upper bound for arbitrary non-ASCII (emoji, Cyrillic, etc.).
      total += Buffer.byteLength(tok, "utf8");
    }
  }
  return Math.ceil(total);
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
