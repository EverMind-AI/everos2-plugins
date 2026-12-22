"""Validate identity before trusting a server assertion. Never coerce returned IDs."""

from __future__ import annotations

from typing import TypeGuard

from ...ports.client import ClientConfig


def valid_subject_id(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and bool(value.strip())


def valid_saved_identity(subject: object, space: object) -> bool:
    """Older profiles may omit an ID, but a malformed ID proves nothing."""
    return all(value is None or valid_subject_id(value) for value in (subject, space))


def matches_identity(
    identity: dict[str, object], subject: str | None, space_id: str | None
) -> bool:
    """Require a concrete subject. Check every identity field pinned by this profile."""
    owner = identity.get("subject")
    actual = owner.get("id") if isinstance(owner, dict) else None
    return (
        valid_subject_id(actual)
        and (not subject or subject == actual)
        and (not space_id or space_id == identity.get("space_id"))
    )


def matches_client(identity: dict[str, object], cfg: ClientConfig) -> bool:
    return matches_identity(identity, cfg.subject, cfg.space_id)
