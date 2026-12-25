"""Prove that adding a service does not require an onboarding or host branch.

These tests exercise protocol values and local preconditions only. The shared
contract suite checks the requests sent by the distributed clients.
"""

from __future__ import annotations

import ast
import re
from dataclasses import replace
from pathlib import Path

import pytest

from hermes.adapters.hosts.hermes.workflows import begin_login
from hermes.adapters.services import registry
from hermes.adapters.services.browser import accepts_claim
from hermes.adapters.services.exchange import exchange
from hermes.adapters.services.invitations import resume_service
from hermes.adapters.services.previews import (
    describe_preview,
    inspect_invitation,
)
from hermes.adapters.services.protocol import (
    Access,
    InvitationError,
    Redemption,
    resolve_access,
)
from hermes.core.connection.addresses import normalize_url
from hermes.ports.client import ClientConfig

ROOT = Path(__file__).resolve().parents[1]
SITE = "https://service.invalid"
OTHER = "https://other.invalid"
WEB = "https://web.invalid"
ENV = {"EVEROS_CLOUD_URL": SITE, "EVEROS_CLOUD_WEB_URL": WEB}
PROJECT = {"project_id": "p", "project_name": "Project", "require_approval": False}


def _request(site: str = SITE) -> Redemption:
    return Redemption(site, "opaque", Access(site, SITE, "project"), "opaque", {})


def _preview(request, data, *, identity=None, expected=None, status=200):
    return describe_preview(
        request, status, {"data": data}, expected or {}, identity or {}, inspect=False
    ).outcome


def test_new_deployment_only_registers_a_service(monkeypatch, tmp_path: Path):
    """A service may require an existing account and scope, with no browser."""
    third = replace(
        registry.GATEWAY,
        browser_login=False,
        exchange=replace(
            registry.GATEWAY.exchange,
            invitations="members/accept",
            preview="members/inspect",
            status="members/progress",
            receipt="third",
        ),
    )

    def select(target, gateway):
        return third if target == OTHER else None

    monkeypatch.setattr(registry, "SELECTORS", (*registry.SELECTORS, select))
    request = _request(OTHER)
    assert request.access.route == "members/accept"
    assert request.access.preview_route == "members/inspect"
    assert not request.access.can_sign_in
    assert request.access.receipt_fields() == {"deployment": "third"}
    assert request.access.expected_fields({"space_id": "s"}) == {
        "expected_space_id": "s"
    }
    assert not request.access.valid_reply(True, False)
    assert _preview(request, PROJECT) == "denied"
    scoped = {**PROJECT, "space_id": "s", "space_name": "Service"}
    assert _preview(request, scoped, identity={"space_id": "wrong"}) == "denied"
    assert (
        _preview(
            request, scoped, identity={"space_id": "s"}, expected={"target": "Service"}
        )
        == "verified"
    )
    assert (
        _preview(
            request, scoped, identity={"space_id": "s"}, expected={"target": "other"}
        )
        == "mismatch"
    )
    # A key from the default service cannot authorize a request or browser handoff.
    cfg = ClientConfig(SITE, "original", "user", "default", tmp_path / "client.json")
    assert (
        inspect_invitation(request, cfg, {}, inspect=False, timeout=1).outcome
        == "identity_required"
    )
    assert (
        exchange(OTHER, request.access, None, {"code": "opaque"}, 1).reason
        == "identity_required"
    )
    assert not cfg.client_config.exists()
    row = {"deployment": "third", "space_id": "s"}
    assert resume_service(OTHER, row, ENV) == third
    for invalid in (
        {},
        {"paired": True},
        {"paired": False},
        {"deployment": "unknown"},
        {**row, "paired": False},
    ):
        assert not resume_service(OTHER, invalid, ENV)
    assert not resume_service(SITE, row, ENV)
    assert not resume_service("https://another.invalid", row, ENV)


def test_browser_does_not_imply_scope_or_project_protocol(monkeypatch):
    """Use the direct exchange with a browser, without any space identifier."""
    login = replace(registry.DIRECT, browser_login=True)
    monkeypatch.setattr(registry, "SELECTORS", (lambda target, gateway: login,))
    request = _request()
    assert request.access.can_sign_in
    assert request.access.accepts_form
    assert request.access.route == "collab/invites/redeem"
    assert request.access.valid_reply(True, False)
    assert request.access.receipt_fields() == {"paired": False}
    assert request.access.expected_fields(
        {"space_id": "unused", "project_id": "p"}
    ) == {"expected_project_id": "p"}
    assert (
        _preview(request, PROJECT, expected={"target": "service.invalid"}) == "verified"
    )
    assert _preview(request, {"require_approval": True}) == "verified"
    assert _preview(request, PROJECT, status=404) == "legacy"
    assert request.access.grant_state(None) == "joined"
    assert request.access.grant_state("confirming") != "pending_approval"
    assert not _request(OTHER).access.can_sign_in
    grant = {"subject_id": "member", "kind": "device", "status": "joined", "key": "one"}
    assert accepts_claim(login, {}, grant, existing_key=False, pinned=False)
    assert not accepts_claim(
        registry.GATEWAY, {}, grant, existing_key=False, pinned=False
    )


@pytest.mark.parametrize(
    ("login", "scoped"), [(False, False), (False, True), (True, False), (True, True)]
)
def test_member_claim_checks_each_capability_independently(monkeypatch, login, scoped):
    service = replace(registry.GATEWAY, browser_login=login, require_space=scoped)
    monkeypatch.setattr(registry, "SELECTORS", (lambda target, gateway: service,))
    request = _request()
    assert request.access.grant_state("confirming") == "pending_approval"
    assert request.access.grant_state(None) != "joined"
    assert request.access.requires_member
    assert not request.access.valid_reply(True, False)
    assert _preview(request, PROJECT) == ("denied" if scoped else "verified")
    assert _preview(request, {}, status=405) == (
        "login" if login else "identity_required"
    )
    assert (
        _preview(request, {**PROJECT, "space_id": "s"}, identity={"space_id": "s"})
        == "verified"
    )
    assert (
        _preview(
            request,
            {"require_approval": False, "space_id": "s"},
            identity={"space_id": "s"},
        )
        == "denied"
    )


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("project_id", 0),
        ("project_id", ""),
        ("project_name", False),
        ("project_name", " "),
        ("require_approval", 1),
        ("subject_id", ""),
        ("subject_id", "other"),
        ("subject_id", True),
        ("needs_name", "false"),
        ("requires_sign_in", 1),
    ],
)
def test_malformed_preview_cannot_authorize_join(field, value):
    assert (
        _preview(
            _request(OTHER),
            {**PROJECT, field: value},
            identity={"subject": {"id": "member"}},
        )
        == "denied"
    )


def test_login_cannot_change_service_after_preview(tmp_path: Path):
    cfg = ClientConfig(None, None, None, "default", tmp_path / "client.json")
    result = begin_login(OTHER, "private-example", cfg, ENV)
    assert not result["ok"]
    assert "private-example" not in str(result)
    assert not list(tmp_path.iterdir())


def test_old_receipt_is_bound_to_its_original_exchange():
    assert resume_service(OTHER, {}, ENV) == registry.DIRECT
    assert resume_service(OTHER, {"paired": False}, ENV) == registry.DIRECT
    assert (
        resume_service(SITE, {"paired": True, "space_id": "s"}, ENV) == registry.GATEWAY
    )
    assert not resume_service(OTHER, {"paired": True, "space_id": "s"}, ENV)
    assert not resume_service(SITE, {"paired": False}, ENV)
    assert not resume_service(SITE, {"paired": True}, ENV)


def test_conflicting_registration_never_sends_the_invitation(monkeypatch):
    monkeypatch.setattr(
        registry,
        "SELECTORS",
        (*registry.SELECTORS, lambda target, gateway: registry.DIRECT),
    )
    with pytest.raises(InvitationError, match="service configuration"):
        resolve_access(
            "f" * 32,
            (SITE, WEB),
            current=SITE,
            explicit=None,
            pinned=None,
            normalize_url=normalize_url,
        )


def test_core_and_onboarding_have_no_deployment_branches():
    """Guard against reintroducing wire strings, host selectors or protocol flags."""
    core = set((ROOT / "core").rglob("*.py"))
    onboarding = set((ROOT / "application").rglob("*.py"))
    protocol = re.compile(
        r"evr-(?:inv|key)-|evk_|/join/|#pair=|\{26\}|/api/v3/|code_invalid|\b(?:cloud|oss|paired)\b",
        re.I,
    )
    brand = re.compile(
        r"\b(?:codex|claude|cursor|hermes|opencode|antigravity|dsh)\b", re.I
    )
    for path in sorted(core | onboarding):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        # Assigning a pagination cursor to a request is not host selection.
        page_keys = {
            item.slice
            for item in ast.walk(tree)
            if isinstance(item, ast.Subscript)
            and isinstance(item.ctx, ast.Store)
            and isinstance(item.value, ast.Name)
            and item.value.id == "params"
        }
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                assert not protocol.search(node.value), (path, node.lineno)
                if node.value != "cursor" or node not in page_keys:
                    assert not brand.search(node.value), (path, node.lineno)
                # Tool routing uses the same words for a local project mismatch.
                if path in onboarding or path.parent.name == "onboarding":
                    assert node.value != "target_mismatch", (path, node.lineno)
            if isinstance(node, ast.Attribute):
                assert node.attr not in {
                    "browser_login",
                    "require_space",
                    "paired",
                    "deployment",
                }, (path, node.lineno)
            if isinstance(node, ast.Name):
                assert node.id not in {"_cloud_settings", "paired", "cloud"}, (
                    path,
                    node.lineno,
                )
            if isinstance(node, ast.keyword):
                assert node.arg not in {"cloud", "paired"}, (path, node.lineno)
