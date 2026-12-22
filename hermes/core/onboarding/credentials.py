"""Apply the selected services' privacy rules without inspecting the active login."""

from __future__ import annotations

import json
from typing import Any

from ...ports.privacy import CredentialFormats


def includes_credential(formats: CredentialFormats, /, value: Any) -> bool:
    text = (
        value
        if isinstance(value, str)
        else json.dumps(value, ensure_ascii=False, default=str)
    )
    return any(pattern.search(text) for rules in formats for pattern in rules.blocked)


def includes_invitation(formats: CredentialFormats, /, text: str) -> bool:
    return any(
        pattern.search(text) for rules in formats for pattern in rules.invitations
    )


def private_label(formats: CredentialFormats, /, text: str) -> bool:
    return any(
        pattern.search(text) for rules in formats for pattern in rules.private_labels
    )


def redact_invitations(formats: CredentialFormats, /, text: str) -> str:
    for rules in formats:
        for pattern in rules.invitations:
            text = pattern.sub("[redacted-invite-code]", text)
    return text


def redact_credentials(formats: CredentialFormats, /, text: str) -> str:
    text = redact_invitations(formats, text)
    for rules in formats:
        for pattern in rules.confirmations:
            text = pattern.sub("[redacted-confirmation]", text)
        for pattern in rules.keys:
            text = pattern.sub("[redacted-api-key]", text)
    return text


def _safe_label(formats: CredentialFormats, /, value: object) -> bool:
    return (
        isinstance(value, str)
        and 0 < len(value.strip()) <= 256
        and value.isprintable()
        and not includes_credential(formats, value)
    )
