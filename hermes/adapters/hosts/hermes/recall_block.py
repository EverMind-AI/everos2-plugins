"""Render a bounded, tag-safe memory block for the native prompt."""

from __future__ import annotations

import json
import re
from typing import Any

from ....assembly import service
from ....core.memory.ledger import AgentLedger, is_agent_memory_item, review_notice
from ....core.memory.render import BLOCK_MAX_TOKENS, render_agent_memory
from ....core.memory.tokens import estimate_tokens
from .feedback_text import MEMORY_HEADERS

MEMORY_OPEN = "<everos_memory>"
MEMORY_CLOSE = "</everos_memory>"

_XML_TAG_RE = re.compile(r"<(\s*/?\s*[A-Za-z][A-Za-z0-9_:-]*[^>]*)>")

_YAML_FRONTMATTER_RE = re.compile(r"\A---\s*\n.*?\n---\s*(?:\n|\Z)", re.S)

_ITEM_MAX_CHARS = 300
_PROFILE_MAX_LINES = 8
_BLOCK_MAX_CHARS = 8000


def _neutralize_tags(text: str) -> str:
    """Neutralize all XML/HTML-like tags so recalled memories cannot escape
    `<everos_memory>` or Hermes's `<memory-context>` fence (matches render.js)."""
    return _XML_TAG_RE.sub(r"[\1]", text)


def _strip_frontmatter(text: str) -> str:
    return _YAML_FRONTMATTER_RE.sub("", text).strip()


def _clamp_item(text: str, max_chars: int = _ITEM_MAX_CHARS) -> str:
    s = " ".join(text.split())
    if len(s) <= max_chars:
        return s
    return f"{s[: max_chars - 1].rstrip()}…"


def _with_pictures(item):
    content = item.get("content")
    if not isinstance(content, str):
        return content
    if (
        item.get("type") == "collab.item"
        and (item.get("data") or {}).get("current") is False
    ):
        content = "[not current] " + content
    captions = [
        "[Picture] " + p["content"]
        for p in item.get("related_pictures") or []
        if not p.get("reference_only") and p.get("content")
    ]
    return " ".join([content, *captions])


def _render_recall(
    items: list[dict[str, Any]],
    profile: Any = None,
    *,
    own_session_id: str | None = None,
    ledger: AgentLedger | None = None,
    lang: str = "en",
    feedback_lang: str | None = None,
) -> tuple[str, int, dict[str, list[str]] | None]:
    # Older services may still have credential-bearing memories. Drop whole
    # records before clipping, including picture captions and profile items.
    items = [
        item
        for item in items
        if isinstance(item, dict) and not service.includes_credential(item)
    ]
    if profile and service.includes_credential(profile):
        profile = None
    hint = MEMORY_HEADERS.get(feedback_lang or lang, MEMORY_HEADERS["en"])
    header = f"{MEMORY_OPEN}\n{hint}"
    footer = MEMORY_CLOSE
    agent_items = [it for it in items if is_agent_memory_item(it)]
    other_items = [it for it in items if not is_agent_memory_item(it)]

    if agent_items:
        frame_tokens = estimate_tokens(f"{header}\n\n{footer}") + 2
        total_budget = max(0, BLOCK_MAX_TOKENS - frame_tokens)
        body_sections: list[str] = []
        used_tokens = 0
        count = 0

        profile_texts: list[str] = []
        if isinstance(profile, dict):
            pdata = profile.get("profile_data") or profile.get("content")
            if pdata:
                profile_texts.append(
                    pdata
                    if isinstance(pdata, str)
                    else json.dumps(pdata, ensure_ascii=False)
                )
        elif isinstance(profile, list):
            for p in profile[:3]:
                if (
                    isinstance(p, dict)
                    and isinstance(p.get("content"), str)
                    and p["content"].strip()
                ):
                    profile_texts.append(p["content"])

        prof_lines: list[str] = []
        for raw_prof in profile_texts:
            cleaned = _strip_frontmatter(raw_prof)
            for pline in cleaned.splitlines():
                s = pline.strip()
                if not s or len(prof_lines) >= _PROFILE_MAX_LINES:
                    continue
                candidate = (
                    f"Profile: {_clamp_item(_neutralize_tags(s), _ITEM_MAX_CHARS)}"
                )
                cost = estimate_tokens(candidate) + 1
                if used_tokens + cost > min(total_budget, 600):
                    break
                prof_lines.append(candidate)
                used_tokens += cost
        if prof_lines:
            body_sections.append("\n".join(prof_lines))

        agent_budget = max(0, total_budget - used_tokens)
        rendered_agent = (
            render_agent_memory(
                agent_items, ledger=ledger, lang=lang, max_tokens=agent_budget
            )
            if agent_budget > 0
            else None
        )
        emitted: dict[str, list[str]] | None = None
        if rendered_agent is not None:
            agent_text, emitted, counts = rendered_agent
            body_sections.append(agent_text)
            used_tokens += estimate_tokens(agent_text) + 1
            count += (
                counts["lines"]
                + counts["states"]
                + counts["constraints"]
                + counts["experiences"]
                or counts["tasks"]
            )

        extra_lines: list[str] = []
        for item in other_items[:12]:
            if not isinstance(item, dict):
                continue
            scope = item.get("scope") if isinstance(item.get("scope"), dict) else {}
            source = item.get("source") if isinstance(item.get("source"), dict) else {}
            if (
                own_session_id
                and item.get("type") == "message"
                and (
                    (
                        scope.get("kind") == "session"
                        and scope.get("id") == own_session_id
                    )
                    or source.get("session") == own_session_id
                    or item.get("session_id") == own_session_id
                )
            ):
                continue
            content = _with_pictures(item)
            if not isinstance(content, str) or not content.strip():
                continue
            tag = _neutralize_tags(
                str(scope.get("kind") or item.get("type") or "memory")
            )
            notice = review_notice(item)
            line = f"- [{tag}] {notice + ' ' if notice else ''}{_clamp_item(_neutralize_tags(content.strip()), _ITEM_MAX_CHARS)}"
            cost = estimate_tokens(line) + 1
            if used_tokens + cost > total_budget:
                break
            extra_lines.append(line)
            used_tokens += cost
            count += 1
        if extra_lines:
            body_sections.append("\n".join(extra_lines))

        if not body_sections:
            return "", 0, None
        return "\n".join([header, *body_sections, footer]), count, emitted

    budget = _BLOCK_MAX_CHARS - len(header) - len(footer) - 2
    lines: list[str] = []
    used = 0
    count = 0

    def _add_line(line: str) -> bool:
        nonlocal used
        cost = len(line) + 1
        if used + cost > budget:
            return False
        lines.append(line)
        used += cost
        return True

    profile_texts = []
    if isinstance(profile, dict):
        pdata = profile.get("profile_data") or profile.get("content")
        if pdata:
            profile_texts.append(
                pdata
                if isinstance(pdata, str)
                else json.dumps(pdata, ensure_ascii=False)
            )
    elif isinstance(profile, list):
        for p in profile[:3]:
            if (
                isinstance(p, dict)
                and isinstance(p.get("content"), str)
                and p["content"].strip()
            ):
                profile_texts.append(p["content"])

    prof_lines_added = 0
    for raw_prof in profile_texts:
        cleaned = _strip_frontmatter(raw_prof)
        for pline in cleaned.splitlines():
            s = pline.strip()
            if not s:
                continue
            if prof_lines_added >= _PROFILE_MAX_LINES:
                break
            line = f"Profile: {_clamp_item(_neutralize_tags(s), _ITEM_MAX_CHARS)}"
            if not _add_line(line):
                break
            prof_lines_added += 1

    for item in items[:12]:
        if not isinstance(item, dict):
            continue
        scope = item.get("scope") if isinstance(item.get("scope"), dict) else {}
        source = item.get("source") if isinstance(item.get("source"), dict) else {}
        if (
            own_session_id
            and item.get("type") == "message"
            and (
                (scope.get("kind") == "session" and scope.get("id") == own_session_id)
                or source.get("session") == own_session_id
                or item.get("session_id") == own_session_id
            )
        ):
            continue
        content = _with_pictures(item)
        if not isinstance(content, str) or not content.strip():
            continue
        tag = _neutralize_tags(str(scope.get("kind") or item.get("type") or "memory"))
        notice = review_notice(item)
        line = f"- [{tag}] {notice + ' ' if notice else ''}{_clamp_item(_neutralize_tags(content.strip()), _ITEM_MAX_CHARS)}"
        if not _add_line(line):
            break
        count += 1

    if not lines:
        return "", 0, None
    block = "\n".join([header, *lines, footer])
    return block, count, None
