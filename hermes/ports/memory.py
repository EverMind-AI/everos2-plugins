"""Memory service, session controls and consolidation storage contracts."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager
from typing import Any, Protocol

from .client import EverosError

Record = dict[str, Any]
Change = Callable[[Record], Record | None]


class ControlBlockedError(EverosError):
    """A persisted privacy decision prevents this request."""

    def __init__(self, message: str = "", *, after_send: bool = False) -> None:
        super().__init__(message)
        self.after_send = after_send


class PolicyPausedError(ControlBlockedError):
    """Automatic recall/capture is paused by user recording policy."""

    def __init__(self, message: str, *, reason: str) -> None:
        super().__init__(message)
        self.reason = reason


class ProjectBoundError(ControlBlockedError):
    """A project binding already prevents changing to personal mode."""


class ResourceMissingError(EverosError):
    """The service has no matching resource."""


class SessionGoneError(EverosError):
    """The original session was removed and must not be recreated in place."""


class SessionConflictError(EverosError):
    """Retry only after checking the existing session or turn."""


class PermissionLostError(EverosError):
    """The service no longer allows an operation that was in progress."""


class SessionStore(Protocol):
    session_id: str
    subject: str | None
    space_id: str | None
    connection: str

    def has_snapshot(self) -> bool: ...
    def inspect(self) -> Record | None: ...

    def inherit(self, parent: SessionStore) -> None: ...
    def current_connection(self) -> str: ...
    def read(self) -> Record: ...
    def locked(self, *, repair: bool = False) -> AbstractContextManager[Record]: ...
    def network(self) -> AbstractContextManager[None]: ...
    def save(self, state: Record) -> None: ...


class SessionReader(Protocol):
    def get_session(self, session_id: str, *, timeout: float) -> Record: ...


class SessionCloser(SessionReader, Protocol):
    def me(self, *, timeout: float) -> Record: ...
    def add_messages(
        self,
        *,
        session_id: str,
        messages: list[Record],
        project_id: str | None = None,
        end_of_session: bool = False,
    ) -> Record: ...


class HistoryClient(SessionReader, Protocol):
    url: str
    key: str

    def me(
        self,
        *,
        timeout: float = ...,
        assistant_scope: bool = False,
    ) -> Record: ...
    def assistant_scope(self, *, timeout: float) -> Record: ...
    def recording_check(
        self, *, anchor_hashes: list[str], timeout: float
    ) -> str | None: ...


class HandoffClient(Protocol):
    verified_owner: tuple[str, str | None] | None

    def capture_state(self, session_id: str) -> Record: ...
    def me(self, *, session_id: str, timeout: float) -> Record: ...
    def navigation(
        self, project_id: str, session_id: str, *, timeout: float
    ) -> Record: ...
    def collab_task(self, task_id: str, *, timeout: float) -> Record: ...


class ConsolidationClient(Protocol):
    def list_memories(self, params: Record, *, timeout: float) -> Record: ...
    def me(self, *, timeout: float) -> Record: ...
    def get_task(self, task_id: str, *, timeout: float) -> Record: ...
    def consolidate(
        self, *, since: str | None = None, timeout: float, auto_trigger: Record | None = None
    ) -> Record: ...


class ConsolidationStore(Protocol):
    def read(self) -> Record: ...
    def mutate(self, change: Change, *, stage: str) -> tuple[bool, Record]: ...
    def backoff(self) -> bool: ...
    def retry_delay(self, failures: int) -> int: ...
