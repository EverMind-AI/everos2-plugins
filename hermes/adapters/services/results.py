"""Project service replies to the identity and settings used by the application."""

from __future__ import annotations

from ...ports.service import Record


def fields(data: Record, names: set[str]) -> Record:
    return {k: v for k, v in data.items() if k in names}


def identity(data: Record) -> Record:
    result = fields(
        data,
        {
            "management",
            "is_owner",
            "is_team_admin",
            "subject",
            "projects",
            "space_id",
            "has_more",
            "next_cursor",
        },
    )
    if isinstance(result.get("subject"), dict):
        result["subject"] = fields(
            data["subject"], {"id", "name", "role", "created_at"}
        )
    if isinstance(result.get("projects"), list):
        result["projects"] = [
            fields(row, {"id", "name", "archived_at", "access"})
            if isinstance(row, dict)
            else row
            for row in data["projects"]
        ]
    return result


def scope(data: Record) -> Record:
    return fields(
        data,
        {
            "outside_projects",
            "project_ids",
            "space_id",
            "supports_all_writable_projects",
        },
    )
