"""Inputs to the native onboarding workflows. Only the composition root selects implementations."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager
from dataclasses import dataclass, field
from pathlib import Path
from re import Pattern
from typing import Any, NamedTuple, Protocol

from .client import ClientConfig
from .memory import ConsolidationStore, SessionStore
from .profiles import ProfileStore
from .service import Record
from .workspace import WorkspaceOperations

Settings = dict[str, str]
Endpoints = tuple[str | None, str | None]


class InvitationError(ValueError):
    """A displayable error that never includes the input or the credential."""


class Access(Protocol):
    """Decisions supplied by the selected service for this credential type."""

    device: bool
    project_claim: bool
    requires_member: bool
    accepts_form: bool
    can_sign_in: bool

    def bootstrap(self, subject: object) -> bool: ...
    def receipt_fields(self) -> Record: ...
    def progress_supported(self, preview: Record) -> bool: ...
    def requires_proof(self, data: Record) -> bool: ...
    def grant_state(self, status: object) -> str | None: ...
    def valid_reply(self, sent_auth: bool, reused: bool) -> bool: ...


class BrowserLogin(NamedTuple):
    target: str | None
    code: str
    sign_in: bool


class Redemption(NamedTuple):
    target: str
    code: str
    access: Access
    invitation: str | None
    review_secret: str


@dataclass(frozen=True)
class Reply:
    reason: str
    data: Record | None = None
    message: str = ""
    definitive: bool = False


@dataclass(frozen=True)
class Preview:
    outcome: str
    identity: Record = field(default_factory=dict)
    details: Record = field(default_factory=dict)


class Applications(Protocol):
    def baseline(self, cfg: ClientConfig) -> str: ...
    def matches_baseline(self, cfg: ClientConfig, value: object) -> bool: ...
    def read(self, cfg: ClientConfig) -> list[Record]: ...
    def find(self, cfg: ClientConfig, target: str, context: str) -> Record | None: ...
    def reserve_check(self, cfg: ClientConfig, entry: Record) -> Record | None: ...
    def save_check(
        self, cfg: ClientConfig, entry: Record, *, release: bool = False
    ) -> bool: ...
    def keep(
        self,
        cfg: ClientConfig,
        entry: Record,
        *,
        remove: bool = False,
        completed: Record | None = None,
        checking: bool = False,
    ) -> None: ...
    def awaiting_introduction(
        self, cfg: ClientConfig, data: Record, *, invitation_session: str | None = None
    ) -> bool: ...
    def introductions(
        self,
        cfg: ClientConfig,
        data: Record,
        identity: Record,
        *,
        invitation_session: str | None = None,
    ) -> list[str]: ...
    def claim_introduction(self, cfg: ClientConfig, data: Record) -> bool: ...
    def claim_welcome(
        self,
        cfg: ClientConfig,
        data: Record,
        *,
        present: bool,
        history: bool,
        personal: bool,
    ) -> Record | None: ...


@dataclass(frozen=True)
class LocalStore:
    profiles: ProfileStore
    applications: Applications
    exclusive: Callable[..., AbstractContextManager[None]]
    fingerprint: Callable[[str, Record], str]
    digest: Callable[[str], str]
    device_receipt: Callable[[str, str], str]
    pinned: Callable[[Settings], bool]
    read_pair: Callable[[Path], Record]
    save_pair: Callable[[Path, Record], None]
    remove_pair: Callable[[Path], None]
    pair_path: Callable[[ClientConfig], Path]
    worker_alive: Callable[[Record], bool]
    import_reminders: Callable[..., Any]
    links: Callable[..., Any]
    folder: Callable[..., Any]
    discover: Callable[..., Any]
    project_anchors: Callable[[str, str | None], list[str]]
    sessions: Callable[[ClientConfig, str], SessionStore]
    resolve_anchors: Callable[..., Any]
    consolidation: Callable[[ClientConfig], ConsolidationStore]
    serve_review: Callable[..., None]
    device_name: Callable[[], str]
    user_name: Callable[..., str]
    user_email: Callable[..., str]


@dataclass(frozen=True)
class ServiceAdapter:
    """Service facts and operations. A preview cannot select a different target."""

    request_endpoints: Callable[[Settings, str, str | None, str | None], Endpoints]
    login_endpoints: Callable[..., Endpoints]
    configured_endpoints: Callable[[Settings], Endpoints]
    connection_entry: Callable[..., tuple[bool, str]]
    connection_input: Callable[[str, str | None, Endpoints], str | None]
    resolve_access: Callable[..., BrowserLogin | Redemption]
    explicit_sign_in: Callable[[str], bool]
    request_context: Callable[[str], str]
    membership_only: Callable[[str], bool]
    connection_hint: Callable[[str | None, Settings], str]
    target_label: Callable[[str | None, Record], str | None]
    status_fields: Callable[[Record], Record]
    connection_request: Callable[[str], bool]
    project_invitation: Callable[[str], bool]
    invitation_page: Callable[..., str]
    preview: Callable[..., Preview]
    existing_membership: Callable[..., tuple[str, Record]]
    credential_status: Callable[..., str]
    verify_exchange: Callable[..., bool]
    exchange: Callable[..., Reply]
    login_service: Callable[..., object | None]
    resume_service: Callable[..., object | None]
    check_progress: Callable[..., str]
    claim: Callable[..., Any]
    accepts_claim: Callable[..., bool]
    verify_grant: Callable[..., bool]
    public: Callable[..., Record]
    includes_credential: Callable[[object], bool]
    safe_label: Callable[[object], bool]
    client: Callable[[str, str], Any]
    read_scope: Callable[..., Record]
    change_scope: Callable[..., None]
    bootstrap: Callable[..., bool]
    classify_failure: Callable[[Exception], str]
    workspace_failure: Callable[[Exception], Record]
    missing_session: Callable[[Any], bool]
    workspace: Callable[[Any], WorkspaceOperations]
    login_help: str
    invite_example: str
    review_invitation: Callable[..., Record]
    review_link: Callable[[str, str], str | None]
    review_problem: Callable[..., str]
    supports_remote_review: Callable[[str], bool]
    includes_invitation: Callable[[str], bool]
    redact: Callable[..., str]
    key_pattern: Pattern[str]
    invitation_pattern: Pattern[str]
    query_text: Callable[..., str]
    agent_query: Callable[..., str]
    # Preserve older positional constructors as well as named arguments.
    review_revision: Callable[[Settings, str], str] | None = None


@dataclass(frozen=True)
class HostAdapter:
    """Local input, prompts and worker lifecycle. Never consumed by the policy layer."""

    name: str
    language: Callable[..., bool]
    display_name: Callable[..., str]
    connection_summary: Callable[..., str]
    recording_prompt: Callable[..., tuple[str, str, dict[str, bool]]]
    notice: Callable[..., str]
    onboarding: Callable[..., str]
    login_prompt: Callable[[str, str], str]
    review: Callable[[Record, Settings], Record]
    launch: Callable[[Path, Record, bool, Settings], None]
    identified: Callable[[str], bool]
    resolve_anchors: Callable[..., Any]
    device_name: Callable[[], str]
    user_name: Callable[..., str]
    user_email: Callable[..., str]
    hints: Settings
    confirmed_profile: Callable[[str], str]
    other_identity: Callable[[str], str]


@dataclass(frozen=True)
class Onboarding:
    local: LocalStore
    service: ServiceAdapter
    host: HostAdapter
