"""Choose a recording change from verified facts, without reading host state."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from ...ports.interaction import Choice
from ...ports.service import Record
from .followup import _valid_scope


@dataclass(frozen=True)
class RecordingDecision:
    action: Literal["REUSE", "ASK_USER", "COMMIT", "BLOCK"]
    reason: str
    setting: str
    value: bool

    @property
    def update(self) -> dict[str, bool]:
        return {self.setting: self.value} if self.action == "COMMIT" else {}


def recording_choice(
    setting: str,
    scope: Record,
    *,
    choice: Choice | bool | None = None,
    current: bool = False,
) -> RecordingDecision:
    if not _valid_scope(scope) or setting != "outside_projects":
        return RecordingDecision("BLOCK", "unverified", "", False)
    field, value = "outside_projects", not scope["outside_projects"]
    if choice is None:
        return RecordingDecision("ASK_USER", "account_setting", field, value)
    if choice is False or choice == "cancel":
        return RecordingDecision("BLOCK", "cancelled", field, value)
    if choice in ("changed", "timed_out", "busy", "unanswered"):
        return RecordingDecision("BLOCK", str(choice), field, value)
    if choice is not True and choice != "accept":
        return RecordingDecision("BLOCK", "unsupported", field, value)
    if not current:
        return RecordingDecision("BLOCK", "changed", field, value)
    return RecordingDecision("COMMIT", "confirmed", field, value)
