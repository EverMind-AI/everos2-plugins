"""Read transcript evidence only on a first, otherwise unverifiable destination."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .transcript import _has_earlier_turn, _host_has_earlier_turn


@dataclass(frozen=True)
class HostOrigin:
    cwd: Callable[[], str | None]
    session_id: str
    home: str
    before_reply: bool
    messages: list[dict[str, Any]] | None

    def has_prior_turn(self) -> bool:
        return _has_earlier_turn(self.messages) or _host_has_earlier_turn(
            self.session_id, self.home, before_reply=self.before_reply
        )
