"""Budget and escape the hierarchical memory block, including review notes."""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Any

from .ledger import AgentLedger, ledger_key, review_notice
from .tokens import estimate_tokens

BLOCK_MAX_TOKENS = 6000
SAID_MAX_TOKENS = 1000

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

_XML_ENTITY_RE = re.compile(r"&(amp|lt|gt|quot|apos|#39|#x27);", re.I)

_TRAILING_PUNCT = "\u3002.\uff1b;"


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
