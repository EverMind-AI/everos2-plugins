"""Stdlib-only AgentMemory query envelope builder, calibrated conservative
token estimator, and hierarchical XML renderer for Hermes Agent.

Mirrors the Node adapters' ``agent-memory.js`` and ``agent-query.js`` so
Hermes shares the exact same ``plugin.json`` config, envelope contract (with
``at`` timestamp), versioned ``id@vN`` delivery ledger, ``why.rank`` priority
budgeting, and entity-safe XML output as all seven Node.js adapters.
"""

from __future__ import annotations

import base64
import json
import re
import zlib
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

AGENT_MEMORY_TYPES: tuple[str, ...] = (
    "agent_node",
    "constraint_context",
    "state",
    "constraint",
    "experience",
)
AGENT_QUERY_MAX_CHARS = 4096
HISTORY_MAX_CHARS = 3000
HISTORY_MAX_TOKENS = 4096
BLOCK_MAX_TOKENS = 6000
SAID_MAX_TOKENS = 1000

_AGENT_ROUTE_TYPES: dict[str, frozenset[str]] = {
    "above": frozenset({"agent_node"}),
    "task": frozenset({"agent_node"}),
    "brief": frozenset({"message", "state", "agent_node"}),
    "summary": frozenset({"state"}),
    "state": frozenset({"state"}),
    "context": frozenset({"agent_node", "constraint_context"}),
    "constraint": frozenset({"constraint"}),
    "experience": frozenset({"experience"}),
}
_AGENT_TYPE_SET = frozenset(AGENT_MEMORY_TYPES)

_MONTHS = (
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
)
_CJK_RE = re.compile(
    r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]"
)
_HISTORICAL_PREFIX_RE = re.compile(
    r"^(?:\[(?:historical|archived)(?:\b[^\]]*)?\]|\(historical\)|\u3010\u5386\u53f2\u3011|\(\u5386\u53f2\))",
    re.I,
)
_INVITE_CODE_RE = re.compile(r"evr-inv-[a-z2-7]+", re.I)
_XML_ENTITY_RE = re.compile(r"&(amp|lt|gt|quot|apos|#39|#x27);", re.I)
_TOKEN_RE = re.compile(
    r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\u3000-\u303f\uff00-\uffef]"
    r"|[A-Za-z]+|[0-9]+|\r?\n|[ \t]+|[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+|[\s\S]"
)
_BMP_COSTS = zlib.decompress(
    base64.b64decode(
        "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"
    )
)
_TRAILING_PUNCT = "\u3002.\uff1b;"


@dataclass
class AgentLedger:
    """Per-session version-qualified delivery ledger cleared on compaction."""

    tasks: set[str] = field(default_factory=set)
    lines: set[str] = field(default_factory=set)
    states: set[str] = field(default_factory=set)
    constraints: set[str] = field(default_factory=set)
    experiences: set[str] = field(default_factory=set)

    def merge(self, emitted: dict[str, list[str]]) -> None:
        for name in ("tasks", "lines", "states", "constraints", "experiences"):
            bucket = getattr(self, name)
            for key in emitted.get(name, ()):
                version = key.split("@review:", 1)[0]
                bucket.difference_update(
                    {old for old in bucket if old.split("@review:", 1)[0] == version}
                )
                bucket.add(key)

    def clear(self) -> None:
        self.tasks.clear()
        self.lines.clear()
        self.states.clear()
        self.constraints.clear()
        self.experiences.clear()


def resolve_lang(config_lang: str, *texts: Any) -> str:
    if config_lang in ("zh", "en"):
        return config_lang
    for text in texts:
        if isinstance(text, str) and text.strip():
            return "zh" if _CJK_RE.search(text) else "en"
    return "en"


def _format_day(iso: Any, lang: str) -> str:
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", str(iso or ""))
    if not m:
        return ""
    month, day = int(m.group(2)), int(m.group(3))
    if lang == "zh":
        return f"{month}\u6708{day}\u65e5"
    if 1 <= month <= 12:
        return f"{_MONTHS[month - 1]} {day}"
    return ""


def _words(lang: str) -> dict[str, Any]:
    if lang == "zh":
        return {
            "intro": "\u8bb0\u5fc6\u4e0e\u7528\u6237\u672c\u8f6e\u8bf4\u6cd5\u4e0d\u4e00\u81f4\u65f6\uff0c\u4ee5\u672c\u8f6e\u4e3a\u51c6\u3002",
            "comma": "\uff0c",
            "listing": "\u3001",
            "historical": "(\u5386\u53f2) ",
        }
    return {
        "intro": "Where recalled work memory disagrees with what the user says in this turn, this turn prevails.",
        "comma": ", ",
        "listing": ", ",
        "historical": "(historical) ",
    }


def _estimate_history_tokens(text: Any) -> int:
    """Keep the original query-history window independent of display budgets."""
    s = str(text or "")
    if not s:
        return 0
    parts = _TOKEN_RE.findall(s)
    if not parts:
        return 0
    total = 0.0
    for i, tok in enumerate(parts):
        code = ord(tok[0])
        if (
            (0x3040 <= code <= 0x30FF)
            or (0x3400 <= code <= 0x4DBF)
            or (0x4E00 <= code <= 0x9FFF)
            or (0xF900 <= code <= 0xFAFF)
            or (0xAC00 <= code <= 0xD7AF)
            or (0x3000 <= code <= 0x303F)
            or (0xFF00 <= code <= 0xFFEF)
        ):
            total += 2.0
        elif (0x41 <= code <= 0x5A) or (0x61 <= code <= 0x7A):
            n = len(tok)
            if n <= 3:
                total += 1.25
            elif n <= 5:
                total += 1.6
            else:
                total += max(1.6, n / 3.0)
        elif 0x30 <= code <= 0x39:
            total += (len(tok) + 1) // 2
        elif tok in ("\n", "\r\n"):
            total += 1.0
        elif code in (0x20, 0x09):
            if tok == " " and i + 1 < len(parts):
                nc = ord(parts[i + 1][0])
                if (0x21 <= nc <= 0x7E) and not (0x30 <= nc <= 0x39):
                    total += 0.15
                else:
                    total += 1.0
            else:
                total += max(1.0, len(tok) / 2.0)
        elif 0x21 <= code <= 0x7E:
            total += len(tok)
        else:
            total += 2.0
    return max(1, int(total + 0.999999))


# Mirrors the masks generated by scripts/injection_costs.py for ASCII pairs.
_COMMON_PAIRS = (
    0x3FEBFEE,
    0x1064810,
    0x00A4D95,
    0x010403B,
    0x1CEBCFE,
    0x00A4830,
    0x0024091,
    0x00A4011,
    0x2AEFEFF,
    0x0040011,
    0x00C0011,
    0x1006919,
    0x10C8819,
    0x108415D,
    0x1FEFCEE,
    0x08EC990,
    0x0100800,
    0x1124955,
    0x04CC0D4,
    0x10EE199,
    0x08EBD7F,
    0x0004011,
    0x0406091,
    0x0080000,
    0x004B011,
    0x0000011,
)


def _word_units(word: str) -> int:
    uncommon = 0
    prev = ord(word[0].lower()) - 97
    for letter in word[1:]:
        code = ord(letter)
        index = (code | 32) - 97
        if code < 97 or not _COMMON_PAIRS[prev] & (1 << index):
            uncommon += 1
        prev = index
    return max(12, len(word) * 3, 10 * (1 + uncommon))


def estimate_tokens(text: Any) -> int:
    """Estimate display cost with the shared dependency-free calibration."""
    parts = _TOKEN_RE.findall(str(text or ""))
    units = 0
    for i, tok in enumerate(parts):
        code = ord(tok[0])
        if 0xD800 <= code <= 0xDFFF:
            units += 36
        elif code > 0xFFFF:
            units += 48
        elif code >= 0x80:
            shift = (code & 3) * 2
            units += 12 * (1 + ((_BMP_COSTS[code >> 2] >> shift) & 3))
        elif (0x41 <= code <= 0x5A) or (0x61 <= code <= 0x7A):
            units += _word_units(tok)
        elif 0x30 <= code <= 0x39:
            units += 12 * ((len(tok) + 2) // 3)
        elif tok in ("\n", "\r\n"):
            units += 12
        elif code in (0x20, 0x09):
            next_code = ord(parts[i + 1][0]) if i + 1 < len(parts) else 0
            if (
                len(tok) == 1
                and 0x21 <= next_code <= 0x7E
                and not (0x30 <= next_code <= 0x39)
            ):
                continue
            units += 12 * ((len(tok) + 2) // 3)
        elif 0x21 <= code <= 0x7E:
            units += max(12, len(tok) * 9)
        else:
            units += 12
    return (units + 11) // 12


def decode_xml_entities_once(text: Any) -> str:
    def _sub(match: re.Match[str]) -> str:
        name = match.group(1).lower()
        return {
            "amp": "&",
            "lt": "<",
            "gt": ">",
            "quot": '"',
            "apos": "'",
            "#39": "'",
            "#x27": "'",
        }.get(name, match.group(0))

    return _XML_ENTITY_RE.sub(_sub, str(text or ""))


def escape_raw_xml_text(text: Any) -> str:
    return (
        str(text or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    )


def escape_xml_text(text: Any) -> str:
    return escape_raw_xml_text(decode_xml_entities_once(text))


def escape_xml_attr(text: Any) -> str:
    return escape_xml_text(text).replace('"', "&quot;").replace("'", "&#x27;")


def _open_tag(tag: str, attrs: Mapping[str, str]) -> str:
    pairs = [f' {k}="{escape_xml_attr(v)}"' for k, v in attrs.items() if v]
    return f"<{tag}{''.join(pairs)}>"


def _clean_item_text(text: Any) -> str:
    raw = decode_xml_entities_once(text).strip().rstrip(_TRAILING_PUNCT)
    return escape_raw_xml_text(raw)


def _group_heading(tag: str, attrs: Mapping[str, str], description: str) -> str:
    header = _open_tag(tag, attrs)
    background = _clean_item_text(description)
    return f"{header}\n<background>{background}</background>" if background else header


def _json_inner_len(text: str) -> int:
    return len(json.dumps(text, ensure_ascii=False)) - 2


def _cut_json_head(text: str, room: int) -> str:
    if room <= 0 or not text:
        return ""
    if _json_inner_len(text) <= room:
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if _json_inner_len(text[:mid]) <= room:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo]


def _cut_json_tail(text: str, room: int) -> str:
    if room <= 0 or not text:
        return ""
    if _json_inner_len(text) <= room:
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if _json_inner_len(text[len(text) - mid :]) <= room:
            lo = mid
        else:
            hi = mid - 1
    return text[len(text) - lo :] if lo > 0 else ""


_NOISE_TAGS = (
    "system-reminder|ide_selection|command-name|command-message|command-args|"
    "local-command-stdout|local-command-caveat|everos_memory|attachment|"
    "function_results|tool_result|task-notification|ide_opened_file|"
    "amux_terminal_context|amux_output_style|environment_context"
)
_PAIRED_NOISE = re.compile(rf"<({_NOISE_TAGS})\b[^>]*>.*?</\1>", re.I | re.S)
_STRAY_NOISE = re.compile(rf"</?({_NOISE_TAGS})\b[^>]*>", re.I)


def _query_text(text: str) -> str:
    plain = _STRAY_NOISE.sub("", _PAIRED_NOISE.sub("", text))
    return _INVITE_CODE_RE.sub("[redacted-invite-code]", plain).strip()


def _pack_history(
    before: Sequence[tuple[str, str]],
    fits_envelope: Callable[[list[list[str]]], bool],
) -> list[list[str]]:
    """Keep whole exchanges, clipping only the newest when it alone is too large."""
    turns: list[list[list[str]]] = []
    for pair in before:
        if not isinstance(pair, (list, tuple)) or len(pair) < 2:
            continue
        role = "agent" if pair[0] == "assistant" else pair[0]
        if role not in ("user", "agent") or not isinstance(pair[1], str):
            continue
        text = _query_text(pair[1])
        if not text:
            continue
        if role == "user" or not turns:
            turns.append([])
        turn = turns[-1]
        if turn and turn[-1][0] == "agent":
            turn.pop()
        turn.append([role, text])

    def fits(pairs: list[list[str]]) -> bool:
        return (
            sum(len(text) for _, text in pairs) <= HISTORY_MAX_CHARS
            and fits_envelope(pairs)
            and sum(_estimate_history_tokens(text) for _, text in pairs)
            <= HISTORY_MAX_TOKENS
        )

    result: list[list[str]] = []
    for turn in reversed(turns):
        candidate = turn + result
        if fits(candidate):
            result = candidate
            continue
        if result:
            break
        low, high = 1, HISTORY_MAX_CHARS // 2
        while low <= high:
            side = (low + high) // 2
            clipped = [
                [
                    role,
                    text
                    if len(text) <= 2 * side + 1
                    else text[:side] + "\u2026" + text[-side:],
                ]
                for role, text in turn
            ]
            if fits(clipped):
                result = clipped
                low = side + 1
            else:
                high = side - 1
        break
    return result


def build_agent_query(
    *,
    message: str,
    session: str = "",
    host: str = "hermes",
    cwd: str = "",
    before: Sequence[tuple[str, str]] = (),
    compactions: int = 0,
    at: str = "",
    limit: int = AGENT_QUERY_MAX_CHARS,
) -> str | None:
    """Build the structured `{"agent_memory":1,...}` JSON envelope within `limit` chars."""
    clean_msg = _query_text(str(message or ""))
    if not clean_msg:
        return None
    norm_cmp = (
        compactions
        if isinstance(compactions, int)
        and not isinstance(compactions, bool)
        and compactions >= 0
        else 0
    )
    norm_at = str(at or "").strip()

    def _make(said: str, earlier: list[list[str]]) -> str:
        payload: dict[str, Any] = {
            "agent_memory": 1,
            "session": str(session or ""),
            "host": str(host or ""),
            "cwd": str(cwd or ""),
            "compactions": norm_cmp,
        }
        if norm_at:
            payload["at"] = norm_at
        payload["message"] = said
        payload["before"] = earlier
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))

    shell_len = len(_make("", []))
    room = limit - shell_len
    if room <= 0:
        return None

    msg = clean_msg
    max_msg = min(room, max(32, (room * 3) // 5))
    if _json_inner_len(msg) > max_msg:
        head_room = (max_msg * 4) // 5
        tail_room = max_msg - head_room
        msg = _cut_json_head(msg, head_room) + _cut_json_tail(msg, tail_room)
    if not msg.strip():
        return None

    earlier = _pack_history(before or (), lambda pairs: len(_make(msg, pairs)) <= limit)
    encoded = _make(msg, earlier)
    return encoded if len(encoded) <= limit else None


def is_agent_memory_item(item: Any) -> bool:
    if not isinstance(item, Mapping):
        return False
    why = item.get("why")
    route = str(why.get("route") or "") if isinstance(why, Mapping) else ""
    prefix = route.split("/", 1)[0]
    allowed = _AGENT_ROUTE_TYPES.get(prefix)
    if not allowed:
        return False
    item_type = str(item.get("type") or "")
    return item_type in allowed or (prefix == "brief" and item_type in _AGENT_TYPE_SET)


def review_notice(item: Mapping[str, Any]) -> str:
    data = item.get("data")
    if isinstance(data, Mapping):
        nested = data.get("item") or data.get("task")
        if isinstance(nested, Mapping) and (notice := review_notice(nested)):
            return notice
    reviews = item.get("reviews") or []
    reasons = {
        "removed" if r.get("note") == "upstream_memory_forgotten" else r.get("reason")
        for r in reviews
        if isinstance(r, Mapping)
    }
    tags = item.get("tags") or {}
    notes = []
    if "purge" in reasons or "removed" in reasons:
        notes.append("source removed")
    if "correct" in reasons:
        notes.append("source corrected")
    if (
        item.get("needs_review")
        or tags.get("needs_review")
        or tags.get("stale")
        or item.get("stale_reason")
    ):
        notes.append("source changed")
    if notes or reasons:
        return "[Needs review" + (": " + "; ".join(notes) if notes else "") + "]"
    return "[Due for review]" if item.get("stale") else ""


def ledger_key(item: Mapping[str, Any]) -> str:
    item_id = str(item.get("id") or "")
    if not item_id:
        return ""
    ver = item.get("version")
    if isinstance(ver, int) and not isinstance(ver, bool) and ver > 0:
        item_id = f"{item_id}@v{ver}"
    causes = sorted(
        f"{r.get('reason')}:{r.get('cause')}"
        for r in item.get("reviews") or []
        if isinstance(r, Mapping)
    )
    return (
        item_id + "@review:" + json.dumps(causes, separators=(",", ":"))
        if causes
        else item_id
    )


def _split_name_desc(content: Any) -> tuple[str, str]:
    text = str(content or "")
    if "\n" not in text:
        return text.strip(), ""
    name, desc = text.split("\n", 1)
    return name.strip(), desc.strip()


def _item_mark(prefix: str, item: Mapping[str, Any], lang: str, comma: str) -> str:
    item_id = str(item.get("id") or "")
    parts = [f"{prefix}{item_id[-4:]}"]
    src = item.get("source")
    day = _format_day(src.get("at") if isinstance(src, Mapping) else None, lang)
    if day:
        parts.append(day)
    return f"[{comma.join(parts)}]"


def _clip_escaped_to_tokens(raw_text: Any, max_tokens: int) -> str:
    raw = decode_xml_entities_once(raw_text).strip()
    if not raw or max_tokens <= 0:
        return ""
    full = escape_raw_xml_text(raw)
    if estimate_tokens(full) <= max_tokens:
        return full
    ellipsis = "\n[...]"
    ellipsis_cost = estimate_tokens(ellipsis)
    if max_tokens <= ellipsis_cost:
        return ""
    target = max_tokens - ellipsis_cost
    lo, hi = 0, len(raw)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if estimate_tokens(escape_raw_xml_text(raw[:mid])) <= target:
            lo = mid
        else:
            hi = mid - 1
    clipped = raw[:lo].rstrip()
    return f"{escape_raw_xml_text(clipped)}{ellipsis}" if clipped else ""


def render_agent_memory(
    items: Sequence[Mapping[str, Any]],
    *,
    ledger: AgentLedger | None = None,
    lang: str = "en",
    max_tokens: int = 3900,
    max_said_tokens: int = SAID_MAX_TOKENS,
) -> tuple[str, dict[str, list[str]], dict[str, int]] | None:
    """Render AgentMemory structured items within `max_tokens`."""
    w = _words(lang)
    seen_tasks = ledger.tasks if ledger else set()
    seen_lines = ledger.lines if ledger else set()
    seen_states = ledger.states if ledger else set()
    seen_constraints = ledger.constraints if ledger else set()
    seen_experiences = ledger.experiences if ledger else set()

    def _rank_of(it: Mapping[str, Any]) -> int:
        why = it.get("why")
        raw = why.get("rank") if isinstance(why, Mapping) else None
        return (
            raw
            if isinstance(raw, int) and not isinstance(raw, bool) and raw > 0
            else 10**9
        )

    tasks: list[dict[str, Any]] = []
    rules: list[dict[str, Any]] = []
    lessons: list[dict[str, Any]] = []
    above: list[str] = []
    current_task: dict[str, Any] | None = None
    contexts_by_bundle: dict[str, tuple[str | None, str, str]] = {}
    unbundled_context: tuple[str | None, str, str] | None = None

    def _item_bundle(item: Mapping[str, Any]) -> str:
        raw = item.get("bundle")
        return raw if isinstance(raw, str) else ""

    def _item_context_kind(item: Mapping[str, Any]) -> str | None:
        if item.get("type") == "constraint_context":
            return "constraint_context"
        for owner in (item.get("node"), item.get("data")):
            if not isinstance(owner, Mapping):
                continue
            raw = owner.get("kind")
            if isinstance(raw, str) and raw:
                return raw
        return None

    def _resolve_context(
        item: Mapping[str, Any], expected_kind: str
    ) -> tuple[str, str]:
        bundle = _item_bundle(item)
        hit = contexts_by_bundle.get(bundle) if bundle else unbundled_context
        if hit is None:
            return "", ""
        context_kind, name, description = hit
        return (
            (name, description) if context_kind in (None, expected_kind) else ("", "")
        )

    for item in items:
        why = item.get("why")
        route = str(why.get("route") or "") if isinstance(why, Mapping) else ""
        kind = route.split("/", 1)[0]
        name, desc = _split_name_desc(item.get("content"))
        item_id = str(item.get("id") or "")
        key = ledger_key(item)
        rank = _rank_of(item)

        if kind == "above":
            if name:
                above.append(name)
            unbundled_context = None
        elif kind == "task":
            prior_review = any(
                old.startswith(key.split("@review:", 1)[0] + "@review:")
                for old in seen_tasks
            )
            is_new = key not in seen_tasks and (
                route == "task/new" or bool(review_notice(item)) or prior_review
            )
            if is_new:
                heading = _group_heading(
                    "states", {"task": name, "part_of": w["listing"].join(above)}, desc
                )
            else:
                heading = _open_tag("states", {"task": name})
            if review_notice(item):
                heading += "\n" + review_notice(item)
            current_task = {
                "id": item_id,
                "key": key,
                "name": name,
                "heading": heading,
                "is_new": is_new,
                "briefs": [],
                "attached_briefs": [],
                "leaves": [],
                "rank": rank,
                "orig_idx": len(tasks),
            }
            tasks.append(current_task)
            above = []
            unbundled_context = None
        elif kind == "brief" and current_task is not None:
            if current_task["is_new"] and item.get("content"):
                current_task["briefs"].append(
                    " ".join(filter(None, [review_notice(item), str(item["content"])]))
                )
        elif kind in ("summary", "state") and current_task is not None:
            bucket = seen_lines if kind == "summary" else seen_states
            if key and key in bucket:
                continue
            src = item.get("source")
            ev = item.get("evidence")
            passage = (
                str(ev.get("passage") or "").strip() if isinstance(ev, Mapping) else ""
            )
            current_task["leaves"].append(
                {
                    "id": item_id,
                    "key": key,
                    "kind": kind,
                    "is_historical": route == "state/historical",
                    "item": item,
                    "at": str(src.get("at") or "") if isinstance(src, Mapping) else "",
                    "passage": passage,
                    "said_text": None,
                    "rank": rank,
                    "seq": len(current_task["leaves"]),
                }
            )
        elif kind == "context":
            context_bundle = _item_bundle(item)
            context_kind = _item_context_kind(item)
            if context_bundle:
                contexts_by_bundle[context_bundle] = (context_kind, name, desc)
                unbundled_context = None
            else:
                unbundled_context = (context_kind, name, desc)
        elif kind in ("constraint", "experience"):
            bucket = seen_constraints if kind == "constraint" else seen_experiences
            if key and key in bucket:
                continue
            dest = rules if kind == "constraint" else lessons
            context, description = _resolve_context(item, f"{kind}_context")
            tag = "constraints" if kind == "constraint" else "experiences"
            dest.append(
                {
                    "id": item_id,
                    "key": key,
                    "heading": _group_heading(tag, {"context": context}, description),
                    "item": item,
                    "rank": rank,
                    "orig_idx": len(dest),
                }
            )

    for t in tasks:
        t["leaves"].sort(key=lambda leaf: (leaf["rank"], leaf["seq"]))
        t["best_rank"] = min((leaf["rank"] for leaf in t["leaves"]), default=t["rank"])
    tasks.sort(key=lambda t: (t["best_rank"], t["orig_idx"]))
    rules.sort(key=lambda r: (r["rank"], r["orig_idx"]))
    lessons.sort(key=lambda x: (x["rank"], x["orig_idx"]))

    intro_tokens = estimate_tokens(w["intro"]) + 1
    leaf_budget = max_tokens - intro_tokens
    if leaf_budget <= 0:
        return None

    def _state_bullet(leaf: dict[str, Any]) -> str:
        prefix = "L" if leaf["kind"] == "summary" else "S"
        raw = decode_xml_entities_once(leaf["item"].get("content")).strip()
        hist = (
            w["historical"]
            if leaf["is_historical"] and not _HISTORICAL_PREFIX_RE.match(raw)
            else ""
        )
        cleaned = escape_raw_xml_text(raw.rstrip(_TRAILING_PUNCT))
        notice = review_notice(leaf["item"])
        return f"- {notice + ' ' if notice else ''}{hist}{cleaned} {_item_mark(prefix, leaf['item'], lang, w['comma'])}"

    def _rule_bullet(prefix: str, item: Mapping[str, Any]) -> str:
        notice = review_notice(item)
        return f"- {notice + ' ' if notice else ''}{_clean_item_text(item.get('content'))} {_item_mark(prefix, item, lang, w['comma'])}"

    for prefix, entries in (("C", rules), ("X", lessons)):
        for entry in entries:
            entry["bullet"] = _rule_bullet(prefix, entry["item"])

    def _grouped_blocks(tag: str, entries: list[dict[str, Any]]) -> list[str]:
        grouped: dict[str, list[str]] = {}
        for entry in entries:
            grouped.setdefault(entry["heading"], []).append(entry["bullet"])
        return [
            "\n".join([heading, *bullets, f"</{tag}>"])
            for heading, bullets in grouped.items()
        ]

    task_budget = leaf_budget
    if (rules or lessons) and any(t["is_new"] or t["leaves"] for t in tasks):
        parts = _grouped_blocks("constraints", rules) + _grouped_blocks(
            "experiences", lessons
        )
        full_rules_tokens = estimate_tokens("\n".join(parts)) + 1
        task_budget -= min(full_rules_tokens, int(leaf_budget * 0.4))

    kept_tasks: list[dict[str, Any]] = []
    task_room = task_budget
    for t in tasks:
        if not t["is_new"] and not t["leaves"]:
            continue
        frame_tokens = estimate_tokens(f"{t['heading']}\n</states>") + 1
        if frame_tokens > task_room:
            continue
        room = task_room - frame_tokens
        fitted: list[dict[str, Any]] = []
        for leaf in t["leaves"]:
            bullet = _state_bullet(leaf)
            cost = estimate_tokens(bullet) + 1
            if cost > room:
                continue
            room -= cost
            fitted.append({**leaf, "bullet": bullet})
        if not t["is_new"] and not fitted:
            continue
        fitted.sort(
            key=lambda leaf: (
                1 if leaf["kind"] == "state" else 0,
                leaf["at"],
                leaf["seq"],
            )
        )
        task_room = room
        kept_tasks.append({**t, "leaves": fitted})

    rules_room = leaf_budget - (task_budget - task_room)
    kept_rules: list[dict[str, Any]] = []
    kept_lessons: list[dict[str, Any]] = []

    def _fit_group(
        tag: str, source: list[dict[str, Any]], dest: list[dict[str, Any]]
    ) -> None:
        nonlocal rules_room
        open_headings: set[str] = set()
        for entry in source:
            wrap_cost = (
                estimate_tokens(f"{entry['heading']}\n</{tag}>") + 1
                if entry["heading"] not in open_headings
                else 0
            )
            cost = wrap_cost + estimate_tokens(entry["bullet"]) + 1
            if cost > rules_room:
                continue
            open_headings.add(entry["heading"])
            rules_room -= cost
            dest.append(entry)

    _fit_group("constraints", rules, kept_rules)
    _fit_group("experiences", lessons, kept_lessons)

    def _assemble() -> str:
        blocks: list[str] = []
        for t in kept_tasks:
            lines = [t["heading"]]
            for brief in t["attached_briefs"]:
                lines.append(f"<original_message>\n{brief}\n</original_message>")
            for leaf in t["leaves"]:
                lines.append(leaf["bullet"])
                if leaf["said_text"]:
                    lines.append(f"<said>\n{leaf['said_text']}\n</said>")
            lines.append("</states>")
            blocks.append("\n".join(lines))
        blocks.extend(_grouped_blocks("constraints", kept_rules))
        blocks.extend(_grouped_blocks("experiences", kept_lessons))
        return "\n".join([w["intro"], *blocks]) if blocks else ""

    text = _assemble()
    if not text:
        return None

    cur_tokens = estimate_tokens(text)
    said_budget = min(max(0, max_tokens - cur_tokens), max(0, max_said_tokens))
    min_passage = 16
    if said_budget > min_passage:
        for t in kept_tasks:
            for raw_brief in t["briefs"]:
                if said_budget <= min_passage:
                    break
                avail = said_budget - (
                    estimate_tokens("<original_message>\n\n</original_message>") + 1
                )
                clipped = _clip_escaped_to_tokens(raw_brief, avail)
                if not clipped:
                    continue
                t["attached_briefs"].append(clipped)
                nxt = _assemble()
                nxt_tok = estimate_tokens(nxt)
                if nxt_tok <= max_tokens:
                    said_budget -= max(0, nxt_tok - cur_tokens)
                    cur_tokens = nxt_tok
                    text = nxt
                else:
                    t["attached_briefs"].pop()
                    break
        for t in kept_tasks:
            for leaf in t["leaves"]:
                if said_budget <= min_passage:
                    break
                if not leaf["passage"]:
                    continue
                avail = said_budget - (estimate_tokens("<said>\n\n</said>") + 1)
                clipped = _clip_escaped_to_tokens(leaf["passage"], avail)
                if not clipped:
                    continue
                leaf["said_text"] = clipped
                nxt = _assemble()
                nxt_tok = estimate_tokens(nxt)
                if nxt_tok <= max_tokens:
                    said_budget -= max(0, nxt_tok - cur_tokens)
                    cur_tokens = nxt_tok
                    text = nxt
                else:
                    leaf["said_text"] = None
                    break

    while text and estimate_tokens(text) > max_tokens:
        if kept_lessons:
            kept_lessons.pop()
        elif kept_rules:
            kept_rules.pop()
        elif kept_tasks:
            last = kept_tasks[-1]
            if last["leaves"]:
                last["leaves"].pop()
                if not last["is_new"] and not last["leaves"]:
                    kept_tasks.pop()
            else:
                kept_tasks.pop()
        else:
            break
        text = _assemble()

    if not text:
        return None

    emitted: dict[str, list[str]] = {
        "tasks": [],
        "lines": [],
        "states": [],
        "constraints": [],
        "experiences": [],
    }
    for t in kept_tasks:
        if t["key"]:
            emitted["tasks"].append(t["key"])
        for leaf in t["leaves"]:
            if not leaf["key"]:
                continue
            bucket = "lines" if leaf["kind"] == "summary" else "states"
            emitted[bucket].append(leaf["key"])
    for r in kept_rules:
        if r["key"]:
            emitted["constraints"].append(r["key"])
    for x in kept_lessons:
        if x["key"]:
            emitted["experiences"].append(x["key"])

    counts = {
        "tasks": len(emitted["tasks"]),
        "lines": len(emitted["lines"]),
        "states": len(emitted["states"]),
        "constraints": len(emitted["constraints"]),
        "experiences": len(emitted["experiences"]),
    }
    return text, emitted, counts
