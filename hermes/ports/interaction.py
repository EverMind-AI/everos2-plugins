"""Only the host can attest to a live user choice."""

from __future__ import annotations

from typing import Literal, Protocol

Choice = Literal[
    "accept", "cancel", "unavailable", "changed", "busy", "timed_out", "unanswered"
]


class Interaction(Protocol):
    def __call__(self, details: str, action: str, /) -> Choice | bool: ...
