"""Plan one connection step from verified facts without reading credentials or making requests."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class ConnectionFacts:
    saved: str | None
    target: str | None
    has_key: bool
    pending: bool = False
    can_choose: bool = False
    invitation: bool = False
    browser_pair: bool = False
    requires_review: bool = False
    credential: str | None = None
    reviewed: bool = False
    current: bool = True


@dataclass(frozen=True)
class ConnectionDecision:
    action: Literal["REUSE", "ASK_USER", "COMMIT", "BLOCK"]
    reason: str
    target: str | None
    next: str
    scope: str = "none"

    @property
    def choices(self) -> tuple[str, ...]:
        return (self.next, "cancel") if self.action == "ASK_USER" else ()


def decide_connection(facts: ConnectionFacts) -> ConnectionDecision:
    """Stop on changed facts. Only a verified identity permits automatic reuse."""
    target = facts.target
    if not facts.current:
        return ConnectionDecision("BLOCK", "changed", target, "blocked")
    if target and facts.saved and target != facts.saved:
        if facts.can_choose:
            return ConnectionDecision(
                "ASK_USER", "different_target", target, "choose", "assistant"
            )
        return ConnectionDecision("BLOCK", "different_target", target, "blocked")
    if facts.pending:
        return ConnectionDecision("BLOCK", "pending_choice", target, "blocked")
    if not facts.invitation and facts.has_key:
        if not facts.credential:
            return ConnectionDecision("BLOCK", "identity_required", target, "verify")
        if facts.credential == "verified":
            return ConnectionDecision("REUSE", "verified", target, "reuse", "assistant")
        if facts.credential != "rejected":
            return ConnectionDecision("BLOCK", facts.credential, target, "blocked")
    if facts.browser_pair:
        return ConnectionDecision("ASK_USER", "sign_in", target, "pair", "assistant")
    if facts.requires_review and not facts.reviewed:
        return ConnectionDecision("BLOCK", "preview_required", target, "review")
    if not target:
        return ConnectionDecision("BLOCK", "missing_target", target, "blocked")
    return ConnectionDecision(
        "COMMIT",
        "verified_invitation" if facts.reviewed else "requested",
        target,
        "redeem",
        "membership" if facts.invitation and facts.has_key else "assistant",
    )
