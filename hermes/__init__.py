"""EverOS native Hermes plugin entry point and backwards-compatible Python exports."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import agent_memory as agent_memory
from . import assistant_setup as assistant_setup
from . import client as client
from . import connection_policy as connection_policy
from . import connection_summary as connection_summary
from . import consolidate as consolidate
from . import controls as controls
from . import pending_join as pending_join
from . import session_project as session_project
from . import workspace as workspace
from .adapters.hosts.hermes.cleanup import _CODE_CLEANUP_REF_RE as _CODE_CLEANUP_REF_RE
from .adapters.hosts.hermes.cleanup import _CODE_RUNNER_TOOL_RE as _CODE_RUNNER_TOOL_RE
from .adapters.hosts.hermes.cleanup import (
    _MCP_DISPATCH_TOOL_RE as _MCP_DISPATCH_TOOL_RE,
)
from .adapters.hosts.hermes.cleanup import (
    _MEMORY_CLEANUP_TOOL_RE as _MEMORY_CLEANUP_TOOL_RE,
)
from .adapters.hosts.hermes.cleanup import (
    _has_memory_cleanup_call as _has_memory_cleanup_call,
)
from .adapters.hosts.hermes.cleanup import (
    _is_memory_cleanup_tool as _is_memory_cleanup_tool,
)
from .adapters.hosts.hermes.cleanup import (
    _is_wrapped_memory_cleanup_call as _is_wrapped_memory_cleanup_call,
)
from .adapters.hosts.hermes.cleanup import (
    _omit_memory_cleanup_turns as _omit_memory_cleanup_turns,
)
from .adapters.hosts.hermes.cleanup import _unwrap_string as _unwrap_string
from .adapters.hosts.hermes.connection_summary import _SWITCH_HINT as _SWITCH_HINT
from .adapters.hosts.hermes.connection_summary import display_name as display_name
from .adapters.hosts.hermes.connection_summary import (
    recording_notice as recording_notice,
)
from .adapters.hosts.hermes.connection_summary import use_chinese as use_chinese
from .adapters.hosts.hermes.consolidation import maybe_consolidate as maybe_consolidate
from .adapters.hosts.hermes.history import (
    read_host_compression_ancestors as read_host_compression_ancestors,
)
from .adapters.hosts.hermes.history import read_host_history as read_host_history
from .adapters.hosts.hermes.join_prompts import _PENDING_APPROVAL as _PENDING_APPROVAL
from .adapters.hosts.hermes.join_prompts import _REJECTED_KEY as _REJECTED_KEY
from .adapters.hosts.hermes.join_prompts import OWNER_HINT as OWNER_HINT
from .adapters.hosts.hermes.join_prompts import is_join_tool as is_join_tool
from .adapters.hosts.hermes.join_prompts import join_instructions as join_instructions
from .adapters.hosts.hermes.join_prompts import onboarding as onboarding
from .adapters.hosts.hermes.memory_tools import (
    _PROJECT_ID_OR_LIST as _PROJECT_ID_OR_LIST,
)
from .adapters.hosts.hermes.project_hint import PROJECT_READS_HINT as PROJECT_READS_HINT
from .adapters.hosts.hermes.provider import NativeProvider as _NativeProvider
from .adapters.hosts.hermes.recall import _CONTINUATION as _CONTINUATION
from .adapters.hosts.hermes.recall import (
    _PROFILE_EVERY_RECALLS as _PROFILE_EVERY_RECALLS,
)
from .adapters.hosts.hermes.recall_block import _BLOCK_MAX_CHARS as _BLOCK_MAX_CHARS
from .adapters.hosts.hermes.recall_block import _ITEM_MAX_CHARS as _ITEM_MAX_CHARS
from .adapters.hosts.hermes.recall_block import _PROFILE_MAX_LINES as _PROFILE_MAX_LINES
from .adapters.hosts.hermes.recall_block import _XML_TAG_RE as _XML_TAG_RE
from .adapters.hosts.hermes.recall_block import (
    _YAML_FRONTMATTER_RE as _YAML_FRONTMATTER_RE,
)
from .adapters.hosts.hermes.recall_block import MEMORY_CLOSE as MEMORY_CLOSE
from .adapters.hosts.hermes.recall_block import MEMORY_OPEN as MEMORY_OPEN
from .adapters.hosts.hermes.recall_block import _clamp_item as _clamp_item
from .adapters.hosts.hermes.recall_block import _neutralize_tags as _neutralize_tags
from .adapters.hosts.hermes.recall_block import _render_recall as _render_recall
from .adapters.hosts.hermes.recall_block import _strip_frontmatter as _strip_frontmatter
from .adapters.hosts.hermes.recall_block import _with_pictures as _with_pictures
from .adapters.hosts.hermes.runtime import MemoryProvider as MemoryProvider
from .adapters.hosts.hermes.runtime import RecallStatus as RecallStatus
from .adapters.hosts.hermes.runtime import (
    _is_hermes_install_dir as _is_hermes_install_dir,
)
from .adapters.hosts.hermes.runtime import _runtime_session_cwd as _runtime_session_cwd
from .adapters.hosts.hermes.runtime import is_trivial_prompt as is_trivial_prompt
from .adapters.hosts.hermes.runtime import spawn_context_thread as spawn_context_thread
from .adapters.hosts.hermes.schemas import TOOL_SCHEMAS as TOOL_SCHEMAS
from .adapters.hosts.hermes.scope_tools import SCOPE_TOOL as SCOPE_TOOL
from .adapters.hosts.hermes.scope_tools import (
    SESSION_PROJECT_TOOL as SESSION_PROJECT_TOOL,
)
from .adapters.hosts.hermes.scope_tools import sync_choices as sync_choices
from .adapters.hosts.hermes.tool_names import _LOCAL_EVEROS_TOOLS as _LOCAL_EVEROS_TOOLS
from .adapters.hosts.hermes.tool_names import _NATIVE_TO_MCP as _NATIVE_TO_MCP
from .adapters.hosts.hermes.tool_names import (
    _check_personal_tool_allowed as _check_personal_tool_allowed,
)
from .adapters.hosts.hermes.tool_names import (
    _normalize_hermes_tool_name as _normalize_hermes_tool_name,
)
from .adapters.hosts.hermes.transcript import _API_KEY_RE as _API_KEY_RE
from .adapters.hosts.hermes.transcript import _CONTROL_RE as _CONTROL_RE
from .adapters.hosts.hermes.transcript import (
    _EVEROS_MEMORY_BLOCK_RE as _EVEROS_MEMORY_BLOCK_RE,
)
from .adapters.hosts.hermes.transcript import _INVITE_CODE_RE as _INVITE_CODE_RE
from .adapters.hosts.hermes.transcript import _MAX_CONTENT_CHARS as _MAX_CONTENT_CHARS
from .adapters.hosts.hermes.transcript import (
    _MEMORY_CONTEXT_BLOCK_RE as _MEMORY_CONTEXT_BLOCK_RE,
)
from .adapters.hosts.hermes.transcript import (
    _TOOL_RESULT_MAX_CHARS as _TOOL_RESULT_MAX_CHARS,
)
from .adapters.hosts.hermes.transcript import (
    _content_fingerprint as _content_fingerprint,
)
from .adapters.hosts.hermes.transcript import _current_history as _current_history
from .adapters.hosts.hermes.transcript import (
    _extract_prior_occurrences as _extract_prior_occurrences,
)
from .adapters.hosts.hermes.transcript import _extract_text as _extract_text
from .adapters.hosts.hermes.transcript import _has_earlier_turn as _has_earlier_turn
from .adapters.hosts.hermes.transcript import (
    _host_has_earlier_turn as _host_has_earlier_turn,
)
from .adapters.hosts.hermes.transcript import (
    _last_user_turn_start as _last_user_turn_start,
)
from .adapters.hosts.hermes.transcript import _map_turn_messages as _map_turn_messages
from .adapters.hosts.hermes.transcript import _message_time_ms as _message_time_ms
from .adapters.hosts.hermes.transcript import (
    _normalize_tool_calls as _normalize_tool_calls,
)
from .adapters.hosts.hermes.transcript import _now_ms as _now_ms
from .adapters.hosts.hermes.transcript import (
    _prefix_fingerprints as _prefix_fingerprints,
)
from .adapters.hosts.hermes.transcript import (
    _redact_invite_codes as _redact_invite_codes,
)
from .adapters.hosts.hermes.transcript import (
    _redact_tool_arguments as _redact_tool_arguments,
)
from .adapters.hosts.hermes.transcript import _stable_id as _stable_id
from .adapters.hosts.hermes.transcript import (
    _strip_injected_memory as _strip_injected_memory,
)
from .adapters.hosts.hermes.transcript import _truncate_middle as _truncate_middle
from .adapters.hosts.hermes.workflows import Workspace as Workspace
from .adapters.hosts.hermes.workflows import assign_project as assign_project
from .adapters.hosts.hermes.workflows import choose_recording as choose_recording
from .adapters.hosts.hermes.workflows import confirm_shared as confirm_shared
from .adapters.hosts.hermes.workflows import connection_details as connection_details
from .adapters.hosts.hermes.workflows import pairing_status as pairing_status
from .adapters.hosts.hermes.workflows import redeem_invite as redeem_invite
from .adapters.hosts.hermes.workflows import resume_applications as resume_applications
from .adapters.hosts.hermes.workflows import resume_pairing as resume_pairing
from .adapters.hosts.hermes.workflows import welcome as welcome
from .adapters.services.memory import Everos2Client as Everos2Client
from .adapters.services.privacy import build_agent_query as build_agent_query
from .adapters.services.privacy import includes_credential as includes_credential
from .application.guarded_client import GuardedClient as GuardedClient
from .core.connection.session_binding import connection_key as connection_key
from .core.connection.sessions import next_engine_session_id as next_engine_session_id
from .core.connection.sessions import session_id_for as session_id_for
from .core.memory.evidence import _observed_capture as _observed_capture
from .core.memory.evidence import _recording_evidence as _recording_evidence
from .core.memory.evidence import _search_timed_out as _search_timed_out
from .core.memory.ledger import AGENT_MEMORY_TYPES as AGENT_MEMORY_TYPES
from .core.memory.ledger import AgentLedger as AgentLedger
from .core.memory.ledger import is_agent_memory_item as is_agent_memory_item
from .core.memory.ledger import review_notice as review_notice
from .core.memory.render import BLOCK_MAX_TOKENS as BLOCK_MAX_TOKENS
from .core.memory.render import render_agent_memory as render_agent_memory
from .core.memory.render import resolve_lang as resolve_lang
from .core.memory.scope import recording_block as recording_block
from .core.memory.tokens import estimate_tokens as estimate_tokens
from .core.project.workspace import WorkspaceError as WorkspaceError
from .core.tools.permissions import _PERSONAL_READ_REF_RE as _PERSONAL_READ_REF_RE
from .core.tools.permissions import _PERSONAL_TOOLS as _PERSONAL_TOOLS
from .core.tools.permissions import _PROJECT_READS as _PROJECT_READS
from .core.tools.permissions import _TEAM_MCP_TOOLS as _TEAM_MCP_TOOLS
from .core.tools.permissions import _concrete as _concrete
from .core.tools.permissions import _foreign_session_filter as _foreign_session_filter
from .core.tools.permissions import _is_own_session_ref as _is_own_session_ref
from .core.tools.workspace import PROJECT_TOOLS as PROJECT_TOOLS
from .infra.config import load_client_config as load_client_config
from .infra.git import resolve_anchors as resolve_anchors
from .infra.session_controls import SessionControls as SessionControls
from .ports.client import ADD_MAX_MESSAGES as ADD_MAX_MESSAGES
from .ports.client import AGENT_NAME as AGENT_NAME
from .ports.client import DEFAULT_TIMEOUT_S as DEFAULT_TIMEOUT_S
from .ports.client import SEARCH_TIERS as SEARCH_TIERS
from .ports.client import SEARCH_TRACKS as SEARCH_TRACKS
from .ports.client import SHORT_TIMEOUT_S as SHORT_TIMEOUT_S
from .ports.client import ClientConfig as ClientConfig
from .ports.client import EverosError as EverosError
from .ports.memory import ControlBlockedError as ControlBlockedError


class EverosMemoryProvider(_NativeProvider):
    """Use this installation's bundled skills and the live host runtime settings."""

    def __init__(self, *, ctx_session_cwd: Any = None) -> None:
        super().__init__(
            ctx_session_cwd=ctx_session_cwd,
            skills=Path(__file__).parent / "skills",
            batch_size=lambda: ADD_MAX_MESSAGES,
            compression_ancestors=read_host_compression_ancestors,
        )


def register(ctx: Any) -> None:
    """Hermes plugin entry point: construct a fresh provider instance per load."""
    ctx_cwd = getattr(ctx, "session_cwd", None)
    provider = EverosMemoryProvider(ctx_session_cwd=ctx_cwd)
    ctx.register_memory_provider(provider)
    register_skill = getattr(ctx, "register_skill", None)
    if callable(register_skill):
        skills_dir = Path(__file__).parent / "skills"
        for skill_name, skill_desc in (
            (
                "everos-manage",
                "Manage EverOS memory, sessions, rules, and workspace setup.",
            ),
            (
                "project-memory",
                "Read the team's shared EverOS project memory and wiki before unfamiliar work.",
            ),
            (
                "handoff",
                "Hand off a coding task to a teammate or another session, inspect what they left, or resume from the EverOS board.",
            ),
            (
                "import-history",
                "Import recent local workspace sessions, check progress, or resume an import.",
            ),
        ):
            register_skill(
                skill_name,
                skills_dir / skill_name / "SKILL.md",
                description=skill_desc,
            )
    register_command = getattr(ctx, "register_command", None)
    if not callable(register_command):
        return
    descriptions = {
        "off": "Stop this session's EverOS recall, uploading, and memory tools.",
        "on": "Resume EverOS from your next message without backfilling history.",
        "personal": "Lock an unbound session to personal memory.",
        "status": "Show this session's EverOS upload and destination settings.",
        "sync": "With a project, show choices without uploading. Without a project, explicitly upload eligible local history.",
        "web": "Open EverOS or confirm a browser sign-in with six digits.",
        "profile": "List, choose, add or remove saved EverOS connections.",
        "confirm": "Confirm a changed identity.",
    }
    for name, description in descriptions.items():

        def handler(raw_args: str, *, session_id: str = "", _name: str = name) -> str:
            return provider.run_command(_name, raw_args, session_id=session_id)

        register_command(
            f"everos:{name}",
            handler,
            description=description,
            args_hint="[project name or id | --personal]" if name == "sync" else "",
            # Privacy changes must follow an in-flight compression so the host
            # supplies the current child ID, not an already-captured parent ID.
            busy_policy="dispatch" if name == "status" else None,
        )
