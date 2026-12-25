"""Accepted workspace arguments and actions are shared by validation and native tool descriptions."""

from __future__ import annotations

from typing import Any

from ..project.workspace import _ACTIONS


LOCAL_ACTIONS = ["discover_local", "link_local", "unlink_local"]


def _tool(name: str, description: str, params: str) -> dict[str, Any]:
    fields = {k: {"type": "string"} for k in params.split()}
    if "action" in fields:
        fields["action"] = {
            "type": "string",
            "enum": _ACTIONS if name == "everos_connector" else LOCAL_ACTIONS,
        }
    return {
        "name": name,
        "description": description
        + " Show the plan first. Repeat with confirm to request the person’s private choice. The plan value alone cannot approve a change.",
        "parameters": {
            "type": "object",
            "properties": fields,
            "additionalProperties": False,
            "required": ["action"] if name == "everos_connector" else [],
        },
    }


PROJECT_TOOLS = [
    _tool(
        "everos_project_init",
        "Use project_id and discover_local to find repositories, then link_local or unlink_local on this device. Selection is a JSON array of relative roots, descendants=exact excludes ordinary subfolders. Omit action for team initialization. Review location and project tools, group chat and agent memory settings.",
        "name project_id cwd confirm action selection descendants",
    ),
    _tool(
        "everos_connector",
        "Use action='list' alone to resolve a requested project name, or with project_id to list sources. "
        "Create paused, authorize in project settings only, check, browse, select an ID, preview, inspect status, sync into the project. Never send secrets.",
        "action project_id connector_id source name query parent selection confirm",
    ),
]
