"""Select safe connector fields and summarize the Wiki pipeline."""

from __future__ import annotations

from typing import Any

_FIELDS = {
    "github": "repos",
    "gitlab": "projects",
    "confluence": "scope",
    "jira": "projects",
    "slack": "channels",
    "gdocs": "folders",
    "gdrive": "folders",
    "feishu": "chats",
    "feishu_docs": "folders",
    "linear": "teams",
    "notion": "pages",
    "tanka": "groups",
    "zoom": "users",
}


def _summary(row: dict[str, Any]) -> dict[str, Any]:
    config = row.get("config") or {}
    fields = (
        ("scope", "spaces", "pages")
        if row["source"] == "confluence"
        else (_FIELDS.get(row["source"]),)
    )
    scope = [
        item if isinstance(item, str) else f"{item['type']}:{item['id']}"
        for field in fields
        for item in (config.get(field) or [])
        if isinstance(item, (str, dict))
    ]
    runs = [
        {
            key: r.get(key)
            for key in (
                "ok",
                "observed",
                "accepted",
                "duplicates",
                "started_at",
                "task_id",
                "skipped",
            )
        }
        for r in (row.get("runs") or [])[:3]
    ]
    return {
        **{
            key: row.get(key)
            for key in (
                "id",
                "name",
                "source",
                "mode",
                "every_minutes",
                "has_credentials",
                "health",
            )
        },
        "scope": scope,
        "runs": runs,
    }


def connector_progress(
    cold: dict[str, Any] | None, wiki: dict[str, Any] | None
) -> dict[str, Any]:
    next_steps = []
    if cold and cold.get("held"):
        next_steps.append("Publish the project introduction to release extraction.")
    if wiki and wiki.get("memory") == "knowledge":
        next_steps.append(
            "Repository snapshots are outside the knowledge-only Wiki scope. Review scope with the admin."
        )
    return {
        "extraction": {
            **cold["extraction"],
            "sources": cold["sources"],
            "held": cold["held"],
        }
        if cold
        else None,
        "wiki": {
            "scope": wiki["memory"],
            "eligible": wiki["sources"],
            "pending": wiki["pending"],
            "pages": wiki["pages"],
            "auto": wiki["auto"],
        }
        if wiki
        else None,
        "next": next_steps,
    }
