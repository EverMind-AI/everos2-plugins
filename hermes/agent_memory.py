"""Stdlib-only AgentMemory query envelope builder, calibrated conservative
token estimator, and hierarchical XML renderer for Hermes Agent.

Mirrors the Node adapters' ``agent-memory.js`` and ``agent-query.js`` so
Hermes shares the exact same ``plugin.json`` config, envelope contract (with
``at`` timestamp), versioned ``id@vN`` delivery ledger, ``why.rank`` priority
budgeting, and entity-safe XML output as all seven Node.js adapters.
"""

from __future__ import annotations

import json
import re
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


def estimate_tokens(text: Any) -> int:
    """Zero-dependency conservative monotone token estimator matching `agent-memory.js`."""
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
            and sum(estimate_tokens(text) for _, text in pairs) <= HISTORY_MAX_TOKENS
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
    reasons = {r.get("reason") for r in reviews if isinstance(r, Mapping)}
    tags = item.get("tags") or {}
    notes = []
    if "purge" in reasons:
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
    current_context = ""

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
        elif kind == "task":
            prior_review = any(
                old.startswith(key.split("@review:", 1)[0] + "@review:")
                for old in seen_tasks
            )
            is_new = key not in seen_tasks and (
                route == "task/new" or bool(review_notice(item)) or prior_review
            )
            if is_new:
                head_parts = [
                    _open_tag(
                        "states", {"task": name, "part_of": w["listing"].join(above)}
                    ),
                ]
                if desc:
                    head_parts.append(_clean_item_text(desc))
                heading = "\n".join(head_parts)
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
            current_context = name
        elif kind in ("constraint", "experience"):
            bucket = seen_constraints if kind == "constraint" else seen_experiences
            if key and key in bucket:
                continue
            dest = rules if kind == "constraint" else lessons
            dest.append(
                {
                    "id": item_id,
                    "key": key,
                    "context": current_context,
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

    has_tasks = any(t["is_new"] or t["leaves"] for t in tasks)
    has_rules = bool(rules or lessons)
    task_budget = leaf_budget
    if has_tasks and has_rules:
        full_rule_parts: list[str] = []
        for tag, prefix, entries in (
            ("constraints", "C", rules),
            ("experiences", "X", lessons),
        ):
            grouped: dict[str, list[str]] = {}
            for e in entries:
                grouped.setdefault(e["context"], []).append(
                    _rule_bullet(prefix, e["item"])
                )
            for ctx, bullets in grouped.items():
                full_rule_parts.append(
                    "\n".join([_open_tag(tag, {"context": ctx}), *bullets, f"</{tag}>"])
                )
        full_rules_tokens = (
            estimate_tokens("\n".join(full_rule_parts)) + 1 if full_rule_parts else 0
        )
        reserved = min(full_rules_tokens, int(leaf_budget * 0.4))
        task_budget = leaf_budget - reserved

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
        tag: str, prefix: str, source: list[dict[str, Any]], dest: list[dict[str, Any]]
    ) -> None:
        nonlocal rules_room
        open_ctxs: set[str] = set()
        for entry in source:
            bullet = _rule_bullet(prefix, entry["item"])
            wrap_cost = (
                estimate_tokens(
                    f"{_open_tag(tag, {'context': entry['context']})}\n</{tag}>"
                )
                + 1
                if entry["context"] not in open_ctxs
                else 0
            )
            cost = wrap_cost + estimate_tokens(bullet) + 1
            if cost > rules_room:
                continue
            open_ctxs.add(entry["context"])
            rules_room -= cost
            dest.append({**entry, "bullet": bullet})

    _fit_group("constraints", "C", rules, kept_rules)
    _fit_group("experiences", "X", lessons, kept_lessons)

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
        for tag, entries in (
            ("constraints", kept_rules),
            ("experiences", kept_lessons),
        ):
            grouped: dict[str, list[str]] = {}
            for e in entries:
                grouped.setdefault(e["context"], []).append(e["bullet"])
            for ctx, bullets in grouped.items():
                blocks.append(
                    "\n".join([_open_tag(tag, {"context": ctx}), *bullets, f"</{tag}>"])
                )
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
