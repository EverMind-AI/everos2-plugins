"""Compatibility imports for the original session_project.py entry point."""

from .adapters.hosts.hermes.connection_summary import display_name as display_name
from .adapters.hosts.hermes.connection_summary import use_chinese as use_chinese
from .adapters.hosts.hermes.scope_tools import (
    SESSION_PROJECT_TOOL as SESSION_PROJECT_TOOL,
)
from .adapters.hosts.hermes.scope_tools import sync_choices as sync_choices
from .adapters.hosts.hermes.workflows import assign_project as assign_project
from .adapters.services.memory import Everos2Client as Everos2Client
from .adapters.services.privacy import includes_credential as includes_credential
from .core.memory.scope import recording_block as recording_block
from .core.memory.scope import writable as writable
from .infra.config import load_client_config as load_client_config
from .infra.git import resolve_anchors as resolve_anchors
from .infra.session_controls import SessionControls as SessionControls
from .ports.client import SHORT_TIMEOUT_S as SHORT_TIMEOUT_S
from .ports.client import ClientConfig as ClientConfig
from .ports.client import EverosError as EverosError

__all__ = [
    "SESSION_PROJECT_TOOL",
    "sync_choices",
    "assign_project",
    "ClientConfig",
    "Everos2Client",
    "EverosError",
    "SessionControls",
]
