"""Data supplied by a service to the local credential filters."""

from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class CredentialFormat:
    """Blocking a complete credential and masking a partial one are distinct.

    Public labels can hide incomplete markers. Invitations in recalled history
    and keys or confirmation codes in tool arguments need separate labels.
    """

    blocked: tuple[re.Pattern[str], ...]
    private_labels: tuple[re.Pattern[str], ...]
    invitations: tuple[re.Pattern[str], ...] = ()
    keys: tuple[re.Pattern[str], ...] = ()
    confirmations: tuple[re.Pattern[str], ...] = ()


CredentialFormats = tuple[CredentialFormat, ...]
