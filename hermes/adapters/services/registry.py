"""Select trusted invitation capabilities by endpoint, never from invitation text.

Login, identity scope and exchange protocol are independent. The receipt marker
pins the exchange used by an in-flight request, including pre-registry files.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, replace

from ...ports.service import Record


@dataclass(frozen=True)
class Exchange:
    invitations: str
    preview: str
    devices: str
    status: str
    requires_member: bool
    project_only: bool
    legacy_form: bool
    supports_progress: bool
    # Existing receipts store the route family as a boolean named "paired".
    receipt: bool | str
    requires_reuse: bool = False
    accepts_confirming: bool = False
    verify_device_mismatch: bool = False
    allow_missing_status: bool = False

    def receipt_fields(self) -> Record:
        if isinstance(self.receipt, bool):
            return {"paired": self.receipt}
        return {"deployment": self.receipt}

    def accepts_receipt(self, entry: Record) -> bool:
        if isinstance(self.receipt, bool):
            return (
                "deployment" not in entry and entry.get("paired", False) is self.receipt
            )
        return "paired" not in entry and entry.get("deployment") == self.receipt


@dataclass(frozen=True)
class Service:
    exchange: Exchange
    browser_login: bool
    require_space: bool
    # A declared service can offer a separate browser without becoming the
    # default sign-in service or adopting its project / identity protocol.
    login_web: str | None = None
    claims_path: str = "/console/everos2/assistant-claims"
    bootstrap_subject: str | None = None
    own_requests_path: str | None = None

    def bootstrap(self, subject: object) -> bool:
        return self.bootstrap_subject is not None and subject == self.bootstrap_subject


DIRECT = Service(
    exchange=Exchange(
        invitations="collab/invites/redeem",
        preview="collab/invites/preview",
        devices="collab/invites/redeem",
        status="collab/invites/status",
        requires_member=False,
        project_only=False,
        legacy_form=True,
        supports_progress=False,
        receipt=False,
        allow_missing_status=True,
    ),
    browser_login=False,
    require_space=False,
    bootstrap_subject="default",
    own_requests_path="/me/join-requests",
)
GATEWAY = Service(
    exchange=Exchange(
        invitations="invites/redeem",
        preview="invites/preview",
        devices="connect/redeem",
        status="invites/status",
        requires_member=True,
        project_only=True,
        legacy_form=False,
        supports_progress=True,
        receipt=True,
        requires_reuse=True,
        accepts_confirming=True,
        verify_device_mismatch=True,
    ),
    browser_login=True,
    require_space=True,
)


validated: dict[str, str] = {}


def _configured(target: str, gateway: str | None) -> Service | None:
    if target in validated and target != gateway:
        return replace(GATEWAY, login_web=validated[target])
    return GATEWAY if gateway and target == gateway else None


# Only shipped selectors may opt in to a different protocol. Never prefer
# one of two conflicting registrations by order.
SELECTORS: tuple[Callable[[str, str | None], Service | None], ...] = (_configured,)
REGISTERED: tuple[tuple[str, Service], ...] = ()


def service_for(target: str, gateway: str | None) -> Service:
    """Only trusted local configuration selects a service implementation."""
    matches = [service for pick in SELECTORS if (service := pick(target, gateway))]
    matches.extend(service for endpoint, service in REGISTERED if endpoint == target)
    if len(matches) > 1:
        raise ValueError("Ambiguous EverOS service configuration.")
    return matches[0] if matches else DIRECT
