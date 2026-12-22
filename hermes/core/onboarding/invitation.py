"""Select the next step after a verified preview. A membership cannot be inferred from a label."""

from __future__ import annotations

from typing import Literal


def preview_step(
    state: str,
    *,
    has_credential: bool,
    has_project: bool,
    has_role: bool,
    requires_sign_in: bool,
    requires_name: bool,
    valid_name: bool,
) -> Literal[
    "rejected", "pending", "identity", "joined", "deny", "review", "name", "submit"
]:
    if state in ("denied", "rejected", "revoked"):
        return "rejected"
    if state in ("pending_approval", "confirming"):
        return "pending" if has_credential else "identity"
    if state == "joined" or has_role:
        if not has_credential or (has_project and not has_role):
            return "deny"
        return "joined"
    if state != "available":
        return "deny"
    if not has_project or (requires_sign_in and not has_credential):
        return "review"
    if not has_credential and requires_name and not valid_name:
        return "name"
    return "submit"
