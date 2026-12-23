"""Select a small, attributable project introduction from verified, untrusted material."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable
from datetime import UTC, datetime

from ...ports.service import Record

Sensitive = Callable[[str], bool]
_STATES = ("todo", "in_progress", "in_review", "blocked", "done", "canceled")


def _snippet(value: object, limit: int, sensitive: Sensitive) -> str:
    if not isinstance(value, str) or len(value) > 256 * 1024 or sensitive(value):
        return ""
    clean = "".join(
        " " if unicodedata.category(char) in ("Cc", "Cf", "Cs") else char
        for char in value
    )
    return " ".join(clean.split())[:limit]


def _page(pid: str, wiki: Record, sensitive: Sensitive) -> list[Record] | None:
    index = wiki.get("wiki_index")
    if (
        wiki.get("project_id") != pid
        or not isinstance(index, dict)
        or index.get("project_id") != pid
        or not isinstance(index.get("pages"), list)
        or "landing" not in index
    ):
        return None
    page = index["landing"]
    body = ""
    if page is not None:
        if (
            not isinstance(page, dict)
            or not isinstance(page.get("body"), str)
            or page.get("project_id") not in (None, pid)
        ):
            return None
        body = page["body"]
        # An empty project's generated homepage contains names and instructions.
        # Only the explicit project description is suitable as a source.
        home = re.search(r"<!-- everos-home -->(.*?)<!-- /everos-home -->", body, re.S)
        if home:
            body = home[1]
        elif str(page.get("id")).startswith("virtual-index:"):
            body = ""
        title = _snippet(page.get("title"), 160, sensitive)
        excerpt = _snippet(body, 480, sensitive)
        if title and excerpt:
            return [
                {
                    "kind": "wiki",
                    "title": title,
                    "ref": "wiki:index.md",
                    "excerpt": excerpt,
                }
            ]
    if not index["pages"]:
        return None if body.strip() else []
    summary = index["pages"][0]
    if not isinstance(summary, dict) or summary.get("project_id") not in (None, pid):
        return None
    path = _snippet(summary.get("path"), 256, sensitive)
    title = _snippet(summary.get("title"), 160, sensitive)
    excerpt = _snippet(summary.get("description"), 480, sensitive)
    if not path or path != summary.get("path") or not title or not excerpt:
        return None
    return [{"kind": "wiki", "title": title, "ref": "wiki:" + path, "excerpt": excerpt}]


def _tasks(pid: str, board: Record, sensitive: Sensitive) -> list[Record] | None:
    tasks = board.get("tasks")
    if (
        board.get("project_id") != pid
        or not isinstance(tasks, dict)
        or not isinstance(tasks.get("items"), list)
    ):
        return None
    if not tasks["items"]:
        return None if tasks.get("total") or tasks.get("has_more") else []
    results: list[tuple[datetime, Record]] = []
    for row in tasks["items"]:
        if not isinstance(row, dict) or row.get("project_id") != pid:
            return None
        ref = _snippet(row.get("id"), 256, sensitive)
        title = _snippet(row.get("name"), 160, sensitive)
        stamp = row.get("updated_at")
        if (
            not ref
            or ref != row.get("id")
            or not title
            or row.get("status") not in _STATES
            or not isinstance(stamp, str)
            or not re.fullmatch(r"\d{4}-\d\d-\d\dT[\d:.+-]+Z?", stamp)
        ):
            continue
        try:
            instant = datetime.fromisoformat(stamp)
        except ValueError:
            continue
        results.append(
            (
                instant if instant.tzinfo else instant.replace(tzinfo=UTC),
                {
                    "kind": "task",
                    "ref": "task:" + ref,
                    "title": title,
                    "status": row["status"],
                    "updated_at": stamp,
                },
            )
        )
    results.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _, item in results[:2]] or None


def project_introduction(
    pid: str, wiki: Record | None, board: Record | None, sensitive: Sensitive
) -> Record:
    """A verified empty project and an unavailable source have different retry rules."""
    if (wiki and wiki.get("denied")) or (board and board.get("denied")):
        return {"source_status": "denied", "sources": []}
    pages = _page(pid, wiki, sensitive) if pid and wiki else None
    tasks = _tasks(pid, board, sensitive) if pid and board else None
    sources = [*(pages or []), *(tasks or [])]
    state = "ready" if sources else "empty" if pages == tasks == [] else "unavailable"
    return {"source_status": state, "sources": sources}
