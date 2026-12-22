"""Native tool definitions and choices for explicit recording and assignment."""

from __future__ import annotations

from ....assembly import service
from ....ports.client import ClientConfig
from .connection_summary import display_name, use_chinese

SCOPE_TOOL = {
    "name": "everos_recording_settings",
    "description": (
        "Only on explicit request, let the person change personal memory outside "
        "projects or lift a saved project restriction. Never answer for them."
    ),
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "setting": {
                "type": "string",
                "enum": ["outside_projects", "writable_projects"],
            },
        },
        "required": ["setting"],
    },
}

SESSION_PROJECT_TOOL = {
    "name": "everos_session_project",
    "description": "Only on explicit request, assign this unsaved, unbound conversation to a writable project from the next message. Never import history or change recording settings.",
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "project_id": {
                "type": "string",
                "description": "Exact project ID the person requested.",
            }
        },
        "required": ["project_id"],
    },
}


def sync_choices(cfg: ClientConfig, target: str) -> str:
    zh = use_chinese(cfg.lang)
    label = display_name(
        {"name": target},
        lambda s: service.includes_credential(s) or bool(cfg.key and cfg.key in s),
    ) or ("指定的项目" if zh else "that project")
    if zh:
        return f"请选择一项。当前设置不变，尚未上传历史。\n1. 从现在开始记录到「{label}」，沿用记录设置，不补传。\n2. 导入历史对话到「{label}」，先确认范围，当前对话不变。\n3. 取消"
    return f"Choose one action. Settings are unchanged and no history was sent.\n1. Assign this conversation to {label} from now on. Keep recording settings.\n2. Import history into {label} after reviewing the selection. Keep this conversation unchanged.\n3. Cancel"
