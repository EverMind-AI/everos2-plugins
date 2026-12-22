"""Client settings, connection snapshots and errors consumed across the plugin."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

AGENT_NAME = "hermes"
ADD_MAX_MESSAGES = 500
DEFAULT_TIMEOUT_S = 15.0
SHORT_TIMEOUT_S = 4.5
RECALL_TIMEOUT_S = 15.0
RECALL_TIMEOUT_MIN_S = 0.5
RECALL_TIMEOUT_MAX_S = 25.0
SEARCH_TIERS = ("light", "medium", "heavy")
SEARCH_TRACKS = ("chat", "work")
MEMORY_MODES = ("all", "agent_memory")
LANG_MODES = ("auto", "zh", "en")
CONSOLIDATE_LEAF_COUNT = 200
CONSOLIDATE_IDLE_LEAF_COUNT = 30
CONSOLIDATE_IDLE_MS = 4 * 60 * 60 * 1000
CONSOLIDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000


class EverosError(Exception):
    """Structured error from an EverOS 2.0 HTTP call."""

    def __init__(self, message: str, *, status: int = 0, code: str = "ERROR") -> None:
        super().__init__(message)
        self.status = status
        self.code = code


@dataclass(frozen=True)
class ClientConfig:
    url: str | None
    key: str | None
    subject: str | None
    profile: str
    client_config: Path
    plugin_config: Path | None = None
    independent: bool = False
    global_file: Path | None = None
    profile_snapshot: str | None = None
    needs_approval: str | None = None
    profile_error: str | None = None
    # Optional opaque binding in the existing client.json schema. Its
    # presence is not a deployment selector.
    space_id: str | None = None
    memory: str = "all"
    tier: str = "medium"
    track: str = "work"
    lang: str = "auto"
    recall_timeout_s: float = RECALL_TIMEOUT_S
    consolidate_auto: bool = True
    consolidate_count: int = CONSOLIDATE_LEAF_COUNT
    consolidate_idle_count: int = CONSOLIDATE_IDLE_LEAF_COUNT
    consolidate_idle_ms: int = CONSOLIDATE_IDLE_MS
    consolidate_check_interval_ms: int = CONSOLIDATE_CHECK_INTERVAL_MS

    @property
    def binding(self) -> tuple[str | None, ...]:
        """Keep credentials and local context in the same cache generation."""
        return self.url, self.key, self.subject, self.space_id

    @property
    def connection_state(self) -> str:
        if self.profile_error:
            return "profile_error"
        if self.needs_approval:
            return "needs_confirmation"
        return "configured" if self.url and self.key else "not_configured"

    @property
    def connected(self) -> bool:
        return bool(self.url and self.key)
