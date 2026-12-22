"""Small callable boundaries used by verification and approval checks."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, Protocol

from .client import ClientConfig

Record = dict[str, Any]


class IdentityRequest(Protocol):
    """Fetch identity without forwarding the credential across a redirect."""

    def __call__(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str],
        timeout: float,
        identity_headers: dict[str, str],
    ) -> tuple[int, Any]: ...


class ScopeReader(Protocol):
    """Reading settings is independent of installation and capture evidence."""

    @property
    def key(self) -> str: ...

    def assistant_scope(self) -> Record: ...


class ApplicationCheck(Protocol):
    """Only query the selected application's service. Never redeem an invitation."""

    def __call__(
        self,
        cfg: ClientConfig,
        row: Record,
        current: Callable[[], bool],
        env: dict[str, str],
    ) -> Record: ...
