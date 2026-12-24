"""Project service replies to the identity and settings used by the application."""

from __future__ import annotations

from ...core.project.anchors import valid_project_anchors
from ...ports.service import Record


def fields(data: Record, names: set[str]) -> Record:
    return {k: v for k, v in data.items() if k in names}


def _project(row: object) -> object:
    if not isinstance(row, dict):
        return row
    out = fields(row, {"id", "name", "archived_at", "access"})
    anchors = valid_project_anchors(row)
    if anchors is not None:
        out["anchors"] = [fields(anchor, {"kind", "value"}) for anchor in anchors]
    return out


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
        result["projects"] = [_project(row) for row in data["projects"]]
    if isinstance(data.get("assistant_scope"), dict):
        result["assistant_scope"] = fields(
            data["assistant_scope"], {"outside_projects", "project_modes"}
        )
    if isinstance(data.get("session"), dict):
        result["session"] = fields(
            data["session"], {"status", "id", "project_id", "mode", "last_seq"}
        )
    return result


def scope(data: Record) -> Record:
    return fields(
        data,
        {
            "outside_projects",
            "project_modes",
            "space_id",
        },
    )
