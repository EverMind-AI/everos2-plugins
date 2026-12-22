"""Legacy imports for service selection and identity verification."""

from __future__ import annotations

from pathlib import Path

# These standalone entry points are also loaded by path. Resolve sibling
# packages relative to this installation without changing the import path.
if not __package__:
    from runpy import run_path

    _bootstrap = Path(__file__).resolve().parent / "compat" / "standalone.py"
    __package__ = run_path(str(_bootstrap))["PACKAGE"]

from .adapters.services.endpoints import _PRODUCTION_GATEWAY as _PRODUCTION_GATEWAY
from .adapters.services.endpoints import _PRODUCTION_WEB as _PRODUCTION_WEB
from .adapters.services.endpoints import _cloud_endpoint as _cloud_endpoint
from .adapters.services.endpoints import connection_entry as connection_entry
from .adapters.services.endpoints import invitation as invitation
from .adapters.services.endpoints import invitation_page as invitation_page
from .adapters.services.endpoints import matches_target as matches_target
from .adapters.services.endpoints import settings as settings
from .adapters.services.endpoints import valid_gateway as valid_gateway
from .adapters.services.identity import matches_grant as matches_grant
from .adapters.services.identity import verify_connection as verify_connection
from .adapters.services.protocol import _BARE_SECRET_RE as _BARE_SECRET_RE
from .adapters.services.protocol import _CODE_ANY_RE as _CODE_ANY_RE
from .adapters.services.protocol import _CODE_LOWER_RE as _CODE_LOWER_RE
from .adapters.services.protocol import _INVITE_PREFIX as _INVITE_PREFIX
from .adapters.services.protocol import Access as Access
from .adapters.services.protocol import BrowserLogin as BrowserLogin
from .adapters.services.protocol import InvitationError as InvitationError
from .adapters.services.protocol import Redemption as Redemption
from .adapters.services.protocol import decode_invite_payload as decode_invite_payload
from .adapters.services.protocol import extract_invite_code as extract_invite_code
from .adapters.services.protocol import input_problem as input_problem
from .adapters.services.protocol import resolve_access as resolve_access
from .core.connection.addresses import _origin as _origin
from .core.project.access import project_access as project_access
