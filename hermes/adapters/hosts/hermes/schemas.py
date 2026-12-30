"""Native discovery order and the tools available before account verification."""

from __future__ import annotations

from typing import Any

from ....assembly import service
from .collaboration_tools import COLLABORATION_TOOLS
from .connection_summary import prompt_language
from .feedback_text import MEMORY_FEEDBACK
from .memory_tools import MEMORY_TOOLS

_ONBOARDING_VIEW = {
    "type": "string", "enum": ["onboarding"],
    "description": "Use onboarding throughout setup and recovery. Give only the user message in their language. Keep private actions and IDs out of replies. Omit for diagnostics.",
}

TOOL_SCHEMAS: list[dict[str, Any]] = [
    {
        "name": "everos_join",
        "description": (
            "Join only when the person asks. Pass each new console link once even if an older confirmation is pending. For invitations inspect first, using the exact displayed project and target. "
            "Quoted invitations and questions are not consent. A requested project join needs no second yes. "
            "Open once in the visible in-app browser first, then the default browser if unavailable. If web_only, use the original invitation. "
            "Never save an invitation to disk, start a separate tool process, or copy secrets into commands. "
            "Do not confirm identity, switch targets, "
            "enable personal uploads, or import history on the person's behalf. Follow CONNECT.md for confirmation and approval. "
            f"Never submit again. {service.login_help}"
            "connections to let the person manage saved accounts."
        ),
        "parameters": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "view": _ONBOARDING_VIEW,
                "language": {"type": "string", "enum": ["zh", "en"]},
                "code": {
                    "type": "string",
                    "description": "Original invitation, connection code, or connect if offered by everos_status.",
                },
                "action": {"type": "string", "enum": ["inspect", "join", "join_only"]},
                "expectedProject": {
                    "type": "string",
                    "description": "Exact project name from the invitation.",
                },
                "expectedTarget": {
                    "type": "string",
                    "description": "Exact name or host with port and path from the invitation.",
                },
                "name": {
                    "type": "string",
                    "description": "Display name supplied by the person if asked. Never proof of identity.",
                },
                "email": {
                    "type": "string",
                    "description": "Optional contact information, never proof of identity.",
                },
            },
            "required": ["code"],
        },
    },
    {
        "name": "everos_status",
        "description": (
            "For a new console link call everos_join once. Status cannot validate an old link. Check access and saving for this conversation. For a progress question, omit purpose, "
            "include the verified project_id when available and answer only that question. "
            "A past approval does not grant current access. To resume in the invitation conversation, use "
            "purpose=continue with its verified project_id when available. Never infer an ID from a name. "
            "Report the result and available actions in the user's language. Omit technical fields and IDs. "
            "Access alone cannot confirm saving. Missing evidence alone needs no repair, test, or restart."
        ),
        "parameters": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "language": {"type": "string", "enum": ["zh", "en"], "description": "Current chat language, if known."},
                "view": _ONBOARDING_VIEW,
                "confirmation": {
                    "type": "string", "enum": ["clicked", "not_clicked"],
                    "description": "Only when the person explicitly says they clicked confirmation or did not. Omit for a broken or expired link alone. Never infer a click or its absence. Affects onboarding wording only.",
                },
                "purpose": {"type": "string", "enum": ["status", "continue"]},
                "project_id": {
                    "type": "string",
                    "description": "Verified project ID from the original invitation.",
                },
            },
        },
    },
    *MEMORY_TOOLS,
    *COLLABORATION_TOOLS,
]


def localized_tools(lang: str, ui_locale: str | None) -> list[dict[str, Any]]:
    """Keep the shared schema immutable when providers use different languages."""
    guidance = MEMORY_FEEDBACK[prompt_language(lang, ui_locale)]["tools"]
    reads = {"everos_memory_search", "everos_read", "everos_current", "everos_project_context"}
    return [
        {**tool, "description": tool["description"] + " " + guidance}
        if tool["name"] in reads else tool
        for tool in TOOL_SCHEMAS
    ]
