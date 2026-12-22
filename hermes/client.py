"""Backwards-compatible Hermes client API and executable worker entry point."""

from __future__ import annotations

import sys
from pathlib import Path

# These standalone entry points are also loaded by path. Resolve sibling
# packages relative to this installation without changing the import path.
if not __package__:
    from runpy import run_path

    _bootstrap = Path(__file__).resolve().parent / "compat" / "standalone.py"
    __package__ = run_path(str(_bootstrap))["PACKAGE"]

from . import pending_join, profile_store
from . import service as service
from .adapters.hosts.hermes import connection_summary
from .adapters.hosts.hermes.join_cli import _cli_main as _cli_main
from .adapters.hosts.hermes.join_prompts import _BOOTSTRAP_CHOICE as _BOOTSTRAP_CHOICE
from .adapters.hosts.hermes.join_prompts import _PENDING_APPROVAL as _PENDING_APPROVAL
from .adapters.hosts.hermes.join_prompts import _REJECTED_KEY as _REJECTED_KEY
from .adapters.hosts.hermes.join_prompts import ADD_HERE as ADD_HERE
from .adapters.hosts.hermes.join_prompts import OWNER_HINT as OWNER_HINT
from .adapters.hosts.hermes.join_prompts import SELECTION as SELECTION
from .adapters.hosts.hermes.join_prompts import is_join_tool as is_join_tool
from .adapters.hosts.hermes.join_prompts import join_instructions as join_instructions
from .adapters.hosts.hermes.join_prompts import onboarding as onboarding
from .adapters.hosts.hermes.workflows import _after_join as _after_join
from .adapters.hosts.hermes.workflows import _begin_pair as _begin_pair
from .adapters.hosts.hermes.workflows import _check_application as _check_application
from .adapters.hosts.hermes.workflows import (
    _check_saved_identity as _check_saved_identity,
)
from .adapters.hosts.hermes.workflows import _claim_application as _claim_application
from .adapters.hosts.hermes.workflows import _launch_pair as _launch_pair
from .adapters.hosts.hermes.workflows import _offer_switch as _offer_switch
from .adapters.hosts.hermes.workflows import _pair_modes as _pair_modes
from .adapters.hosts.hermes.workflows import _pair_path as _pair_path
from .adapters.hosts.hermes.workflows import _pair_state as _pair_state
from .adapters.hosts.hermes.workflows import _poll_pair as _poll_request
from .adapters.hosts.hermes.workflows import (
    _preview_application as _preview_application,
)
from .adapters.hosts.hermes.workflows import _redeem_code as _redeem_code
from .adapters.hosts.hermes.workflows import _request_review as _request_review
from .adapters.hosts.hermes.workflows import _watch_pair as _watch_pair
from .adapters.hosts.hermes.workflows import _worker_alive as _worker_alive
from .adapters.hosts.hermes.workflows import cancel_pairing as cancel_pairing
from .adapters.hosts.hermes.workflows import confirm_shared as confirm_shared
from .adapters.hosts.hermes.workflows import connection_details as connection_details
from .adapters.hosts.hermes.workflows import pairing_status as pairing_status
from .adapters.hosts.hermes.workflows import redeem_invite as redeem_invite
from .adapters.hosts.hermes.workflows import resume_applications as resume_applications
from .adapters.hosts.hermes.workflows import resume_pairing as resume_pairing
from .adapters.services.endpoints import _cloud_invite as _cloud_invite
from .adapters.services.endpoints import _cloud_settings as _cloud_settings
from .adapters.services.identity import _verify_connection as _verify_connection
from .adapters.services.identity import credential_status as credential_status
from .adapters.services.invitations import _pair_post as _pair_post
from .adapters.services.memory import Everos2Client as Everos2Client
from .adapters.services.privacy import _BARE_TEAM_CODE as _BARE_TEAM_CODE
from .adapters.services.privacy import _CREDENTIAL as _CREDENTIAL
from .adapters.services.privacy import _safe_label as _safe_label
from .adapters.services.privacy import includes_credential as includes_credential
from .adapters.services.protocol import decode_invite_engine as decode_invite_engine
from .adapters.services.protocol import extract_invite_code as extract_invite_code
from .application.pairing import _unexpired as _unexpired
from .core.connection.addresses import _CTRL_RE as _CTRL_RE
from .core.connection.addresses import _SCHEME_RE as _SCHEME_RE
from .core.connection.addresses import _format_host as _format_host
from .core.connection.addresses import _origin as _origin
from .core.connection.addresses import normalize_url as normalize_url
from .core.connection.sessions import _CLIENT_ID_RE as _CLIENT_ID_RE
from .core.connection.sessions import next_engine_session_id as next_engine_session_id
from .core.connection.sessions import session_id_for as session_id_for
from .core.project.access import recording_pause as recording_pause
from .core.project.anchors import _SCP_GIT_RE as _SCP_GIT_RE
from .core.project.anchors import _strip_git_path as _strip_git_path
from .core.project.anchors import normalize_git_remote as normalize_git_remote
from .core.project.anchors import valid_anchor_hashes as valid_anchor_hashes
from .infra.config import _bool_setting as _bool_setting
from .infra.config import _bounded_int as _bounded_int
from .infra.config import _bounded_timeout_s as _bounded_timeout_s
from .infra.config import _expand_home as _expand_home
from .infra.config import _pick_choice as _pick_choice
from .infra.config import _pinned as _pinned
from .infra.config import _read_json_dict as _read_json_dict
from .infra.config import _snapshot as _snapshot
from .infra.config import default_client_config_path as default_client_config_path
from .infra.config import default_plugin_config_path as default_plugin_config_path
from .infra.config import load_client_config as load_client_config
from .infra.config import read_profiles as read_profiles
from .infra.config import write_client_config as write_client_config
from .infra.git import _git as _git
from .infra.git import device_name as device_name
from .infra.git import git_user_email as git_user_email
from .infra.git import git_user_name as git_user_name
from .infra.git import resolve_anchors as resolve_anchors
from .infra.http import _HTTP_OPENER as _HTTP_OPENER
from .infra.http import _http_json as _http_json
from .infra.http import _SafeRedirectHandler as _SafeRedirectHandler
from .infra.pairing import request_state as _request_state
from .infra.receipts import _device_receipt as _device_receipt
from .infra.receipts import _hash as _hash
from .ports.client import ADD_MAX_MESSAGES as ADD_MAX_MESSAGES
from .ports.client import AGENT_NAME as AGENT_NAME
from .ports.client import CONSOLIDATE_CHECK_INTERVAL_MS as CONSOLIDATE_CHECK_INTERVAL_MS
from .ports.client import CONSOLIDATE_IDLE_LEAF_COUNT as CONSOLIDATE_IDLE_LEAF_COUNT
from .ports.client import CONSOLIDATE_IDLE_MS as CONSOLIDATE_IDLE_MS
from .ports.client import CONSOLIDATE_LEAF_COUNT as CONSOLIDATE_LEAF_COUNT
from .ports.client import DEFAULT_TIMEOUT_S as DEFAULT_TIMEOUT_S
from .ports.client import LANG_MODES as LANG_MODES
from .ports.client import MEMORY_MODES as MEMORY_MODES
from .ports.client import RECALL_TIMEOUT_MAX_S as RECALL_TIMEOUT_MAX_S
from .ports.client import RECALL_TIMEOUT_MIN_S as RECALL_TIMEOUT_MIN_S
from .ports.client import RECALL_TIMEOUT_S as RECALL_TIMEOUT_S
from .ports.client import SEARCH_TIERS as SEARCH_TIERS
from .ports.client import SEARCH_TRACKS as SEARCH_TRACKS
from .ports.client import SHORT_TIMEOUT_S as SHORT_TIMEOUT_S
from .ports.client import ClientConfig as ClientConfig
from .ports.client import EverosError as EverosError

# Historical scripts access these attributes on the client module.
store = profile_store
applications = pending_join
summary = connection_summary
_baseline = pending_join.baseline
_save_pair = pending_join.save


def _poll_pair(cfg, independent, gateway, web, state, file):
    """Accept the historical address keyword and unconverted pairing record."""
    return _poll_request(cfg, independent, gateway, web, _request_state(state), file)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--resume-pair"]:
        sys.stdin.buffer.read()
        _watch_pair("--independent" in sys.argv)
    else:
        raise SystemExit(_cli_main())
