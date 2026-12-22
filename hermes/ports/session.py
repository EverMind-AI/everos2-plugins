"""Host facts that must be evaluated lazily only when a conversation is unbound."""

from __future__ import annotations

from typing import Protocol


class ConversationOrigin(Protocol):
    def cwd(self) -> str | None: ...
    def has_prior_turn(self) -> bool: ...
