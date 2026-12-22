"""Guidance for explicit cross-project reads without session assignment."""

from __future__ import annotations

PROJECT_READS_HINT = (
    "On an explicit project question, check access with everos_connector(action=list) alone. "
    "Match the name and use the returned id as project_id for a read. Ask only to resolve ambiguity. "
    "No conversation assignment, repository or automatic recording is required. Never ask for an ID. "
    "If a tool is unavailable, say access is unverified. Leave recording and recall unchanged."
)
