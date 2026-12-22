"""Deduplicate deliveries by version and review within one session."""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

AGENT_MEMORY_TYPES: tuple[str, ...] = (
    "agent_node",
    "constraint_context",
    "state",
    "constraint",
    "experience",
)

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
