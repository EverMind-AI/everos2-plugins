"""Compatibility imports for the original workspace.py entry point."""

from .adapters.hosts.hermes.project_hint import PROJECT_READS_HINT as PROJECT_READS_HINT
from .adapters.hosts.hermes.workflows import Workspace as Workspace
from .adapters.services.connectors import _FIELDS as _FIELDS
from .adapters.services.connectors import _summary as _summary
from .adapters.services.memory import Everos2Client as Everos2Client
from .adapters.services.privacy import includes_credential as includes_credential
from .core.project.workspace import _ACTIONS as _ACTIONS
from .core.project.workspace import WorkspaceError as WorkspaceError
from .core.tools.workspace import PROJECT_TOOLS as PROJECT_TOOLS
from .core.tools.workspace import _tool as _tool
from .infra.git import resolve_anchors as resolve_anchors
from .ports.client import EverosError as EverosError

__all__ = [
    "PROJECT_READS_HINT",
    "PROJECT_TOOLS",
    "WorkspaceError",
    "Workspace",
    "Everos2Client",
    "EverosError",
]
