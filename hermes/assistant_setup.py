"""Compatibility imports for the original assistant_setup.py entry point."""

from . import pending_join as pending_join
from . import profile_store as profile_store
from .adapters.hosts.hermes.connection_summary import display_name as display_name
from .adapters.hosts.hermes.connection_summary import use_chinese as use_chinese
from .adapters.hosts.hermes.scope_tools import SCOPE_TOOL as SCOPE_TOOL
from .adapters.hosts.hermes.workflows import choose_recording as choose_recording
from .adapters.hosts.hermes.workflows import welcome as welcome
from .adapters.services.memory import Everos2Client as Everos2Client
from .adapters.services.privacy import includes_credential as includes_credential
from .adapters.services.recording import _SCOPE as _SCOPE
from .core.memory.scope import writable as writable
from .core.onboarding.followup import _valid_scope as _valid_scope
from .core.onboarding.followup import _verified as _verified
from .core.project.access import project_access as project_access
from .infra.config import load_client_config as load_client_config
from .ports.client import ClientConfig as ClientConfig
from .ports.client import EverosError as EverosError

__all__ = [
    "SCOPE_TOOL",
    "choose_recording",
    "welcome",
    "ClientConfig",
    "Everos2Client",
    "EverosError",
]
