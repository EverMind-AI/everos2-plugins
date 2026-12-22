"""Bind the public onboarding operations to one locally selected target.

Legacy adapters still speak their original wire protocol. Only decisions,
verified facts and operations bound to this request leave this module.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Any

from ...infra.approval_store import approval_receipt, stored_receipt
from ...ports.onboarding import (
    BrowserLogin,
    InvitationError,
    Preview,
    Redemption,
    Reply,
    Settings,
)
from ...ports.service import Record
from . import browser, exchange, identity, invitations, previews, protocol
from .results import fields as _fields
from .results import identity as _identity

_RECEIPT = {
    "status",
    "kind",
    "request_id",
    "project_id",
    "project_name",
    "subject_id",
    "space_id",
    "access",
}
_DETAILS = _RECEIPT | {
    "space_name",
    "require_approval",
    "requires_sign_in",
    "needs_name",
    "supports_application_status",
    "supports_all_writable_projects",
}
_GRANT = _RECEIPT | {"key", "key_reused", "switched"}


def review_invitation(target: str, action: str, **values: str) -> Record:
    data = invitations.review_invitation(target, action, **values)
    return _fields(
        data,
        {
            "status",
            "display_name",
            "outside_projects",
            "use_all_writable_projects",
            "device_code",
            "apply_invitation",
        },
    )


def _verified(
    check: Callable[..., Any], *args: Any, verified: Record | None = None, **kwargs: Any
) -> Any:
    if verified is None:
        return check(*args, **kwargs)
    facts: Record = {}
    result = check(*args, verified=facts, **kwargs)
    verified.update(_identity(facts))
    return result


def credential_status(*args: Any, **kwargs: Any) -> str:
    return _verified(identity.credential_status, *args, **kwargs)


@dataclass(frozen=True, slots=True, repr=False)
class _Access:
    device: bool
    project_claim: bool
    requires_member: bool
    accepts_form: bool
    can_sign_in: bool
    bootstrap: Callable[[object], bool]
    receipt_fields: Callable[[], Record]
    progress_supported: Callable[[Record], bool]
    requires_proof: Callable[[Record], bool]
    grant_state: Callable[[object], str | None]
    valid_reply: Callable[[bool, bool], bool]
    _preview: Callable[..., Preview]
    _exchange: Callable[..., Reply]
    _verify: Callable[..., bool]


def resolve_access(*args: Any, **kwargs: Any) -> BrowserLogin | Redemption:
    request = protocol.resolve_access(*args, **kwargs)
    if isinstance(request, BrowserLogin):
        return request
    target, code, access, invite, source = request
    secret = source.get("s") or code
    if not isinstance(secret, str):
        raise InvitationError("Invalid invitation.")

    def inspect(*params: Any, **options: Any) -> Preview:
        reply = previews.inspect_invitation(request, *params, **options)
        return Preview(
            reply.outcome, _identity(reply.identity), _fields(reply.details, _DETAILS)
        )

    def submit(
        server: str,
        key: str | None,
        body: Record,
        timeout: float,
        *,
        constraints: Record | None = None,
    ) -> Reply:
        if server != target or body.get("code") != code:
            raise InvitationError("Invitation changed before submission.")
        if constraints is not None:
            body = {**body, **access.expected_fields(constraints)}
        reply = exchange.exchange(server, access, key, body, timeout)
        if reply.data is None:
            return reply
        return replace(reply, data=_fields(reply.data, _GRANT))

    def verify(server: str, *params: Any, **options: Any) -> bool:
        return server == target and _verified(
            identity.verify_exchange, access, target, *params, **options
        )

    policy = _Access(
        access.device,
        access.project_claim,
        access.requires_member,
        access.accepts_form,
        access.can_sign_in,
        lambda subject: access.bootstrap(subject),
        lambda: approval_receipt(access.receipt_fields()),
        lambda row: access.progress_supported(row),
        lambda data: access.requires_proof(data),
        lambda state: access.grant_state(state),
        lambda sent, reused: access.valid_reply(sent, reused),
        inspect,
        submit,
        verify,
    )
    return Redemption(target, code, policy, invite, secret)


def preview(request: Redemption, *args: Any, **kwargs: Any) -> Preview:
    if not isinstance(request.access, _Access):
        return Preview("denied")
    return request.access._preview(*args, **kwargs)


def submit(target: str, access: _Access, *args: Any, **kwargs: Any) -> Reply:
    return access._exchange(target, *args, **kwargs)


def verify_exchange(access: _Access, *args: Any, **kwargs: Any) -> bool:
    return access._verify(*args, **kwargs)


@dataclass(frozen=True, slots=True, repr=False)
class _Login:
    _membership: Callable[..., tuple[str, Record]]
    _claim: Callable[..., browser.Claim]
    _accept: Callable[..., bool]
    _verify: Callable[..., bool]


def login_service(server: str, web: str | None, env: Settings) -> _Login | None:
    protocol = browser.login_service(server, web, env)
    if protocol is None:
        return None

    def membership(target: str, *args: Any) -> tuple[str, Record]:
        if target != server:
            return "unavailable", {}
        outcome, facts = browser.existing_membership(target, *args, service=protocol)
        return outcome, _identity(facts)

    def receive(target: str, *args: Any) -> browser.Claim:
        if target != server:
            return browser.Claim("needs_confirmation")
        result = browser.claim(target, *args, service=protocol)
        return (
            result
            if result.data is None
            else replace(result, data=_fields(result.data, _GRANT))
        )

    def verify(target: str, *args: Any, **kwargs: Any) -> bool:
        return target == server and _verified(
            identity.verify_grant, protocol, server, *args, **kwargs
        )

    return _Login(
        membership,
        receive,
        lambda *a, **kw: browser.accepts_claim(protocol, *a, **kw),
        verify,
    )


def existing_membership(*args: Any, service: _Login) -> tuple[str, Record]:
    return service._membership(*args)


def claim(*args: Any, service: _Login) -> browser.Claim:
    return service._claim(*args)


def accepts_claim(service: _Login, *args: Any, **kwargs: Any) -> bool:
    return service._accept(*args, **kwargs)


def verify_grant(service: _Login, *args: Any, **kwargs: Any) -> bool:
    return service._verify(*args, **kwargs)


@dataclass(frozen=True, slots=True, repr=False)
class _Approval:
    _progress: Callable[[str, Record, str | None], str]


def resume_service(target: str, row: Record, env: Settings) -> _Approval | None:
    service = invitations.resume_service(target, stored_receipt(row), env)
    if service is None:
        return None

    def progress(server: str, receipt: Record, key: str | None) -> str:
        if server != target or receipt is not row:
            return "needs_confirmation"
        return invitations.check_progress(service, server, receipt, key)

    return _Approval(progress)


def check_progress(
    service: _Approval, target: str, row: Record, key: str | None
) -> str:
    return service._progress(target, row, key)
