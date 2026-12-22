"""Read a selected target, then commit only a previously verified choice."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol

from .client import ClientConfig


@dataclass(frozen=True)
class ProfileDecision:
    """A local effect and its scope. Never carry a credential in the decision."""

    action: Literal["REUSE", "ASK_USER", "COMMIT", "BLOCK"]
    reason: str
    target: str
    scope: Literal["assistant", "default", "local"]
    binding: str | None
    default: str | None


class ProfileStore(Protocol):
    """Compare snapshots inside the shared lock. Verification happens outside it."""

    def load_client_config(
        self, env: dict[str, str] | None = None, *, independent: bool = False
    ) -> ClientConfig: ...

    def inspect_client_config(
        self, env: dict[str, str] | None = None, *, independent: bool = False
    ) -> ClientConfig: ...

    def profile_pool(self, path: Path) -> dict[str, Any]: ...

    def profile_fingerprint(self, name: str, entry: Mapping[str, Any]) -> str: ...

    def has_legacy_profile(self, path: Path) -> bool: ...

    def read_profiles(
        self, path: Path
    ) -> tuple[str | None, dict[str, dict[str, Any]]]: ...

    def approve_shared(self, cfg: ClientConfig, digest: str) -> None: ...

    def commit_profile_choice(
        self,
        cfg: ClientConfig,
        pool: Mapping[str, Any],
        decision: ProfileDecision,
        *,
        active: Callable[[], bool] | None = None,
    ) -> bool: ...

    def write_client_config(
        self,
        path: Path,
        *,
        url: str,
        key: str,
        subject: str | None,
        profile: str | None = None,
        env: dict[str, str] | None = None,
        independent: bool = False,
        global_file: Path | None = None,
        expected: str | None = None,
        authorized: bool = False,
        space_id: str | None = None,
        device_receipt: str | None = None,
        recover: bool = False,
    ) -> str: ...
