"""Check the objects received by the application, including public methods."""

from __future__ import annotations

from hermes.adapters.services import protocol
from hermes.assembly import service
from hermes.core.connection.addresses import normalize_url
from hermes.ports.onboarding import Redemption

API = "https://api.example.test"
WEB = "https://web.example.test"
OTHER = "https://other.example.test"
ENV = {"EVEROS_CLOUD_URL": API, "EVEROS_CLOUD_WEB_URL": WEB}


def public_names(value: object) -> set[str]:
    return {name for name in dir(value) if not name.startswith("_")}


def test_runtime_access_is_narrow_and_legacy_adapter_is_still_available() -> None:
    for server in (API, OTHER):
        args = {"current": server, "explicit": server, "pinned": None}
        request = service.resolve_access(
            "abcdef" * 5, (API, WEB), **args, normalize_url=normalize_url
        )
        assert isinstance(request, Redemption)
        assert request.review_secret == request.code
        assert not hasattr(request, "source")
        assert public_names(request.access) == {
            "device",
            "project_claim",
            "requires_member",
            "accepts_form",
            "can_sign_in",
            "bootstrap",
            "receipt_fields",
            "progress_supported",
            "requires_proof",
            "grant_state",
            "valid_reply",
        }
        previous = protocol.resolve_access(
            "abcdef" * 5, (API, WEB), **args, normalize_url=normalize_url
        )
        assert isinstance(previous, protocol.Redemption)
        assert previous.access.route == (
            "invites/redeem" if server == API else "collab/invites/redeem"
        )


def test_validated_login_and_recovery_never_return_the_service_registry() -> None:
    login = service.login_service(API, WEB, ENV)
    assert login is not None
    assert not public_names(login)
    assert service.login_service(OTHER, WEB, ENV) is None
    for server, row in (
        (OTHER, {"paired": False}),
        (API, {"paired": True, "space_id": "s"}),
    ):
        approval = service.resume_service(server, row, ENV)
        assert approval is not None
        assert not public_names(approval)
        assert (
            service.resume_service(server, {**row, "paired": not row["paired"]}, ENV)
            is None
        )


def test_project_and_memory_ports_never_return_an_arbitrary_route_builder() -> None:
    from hermes.adapters.services.memory import Everos2Client

    for url in (OTHER, API):
        memory = service.client(url, "example")
        workspace = service.workspace(memory)
        assert not hasattr(memory, "workspace")
        assert not hasattr(workspace, "client")
        assert callable(memory.me) and callable(workspace.project)
        assert callable(Everos2Client(url, "example").workspace)


def test_receipt_only_carries_an_opaque_binding() -> None:
    for server in (API, OTHER):
        request = service.resolve_access(
            "abcdef" * 5,
            (API, WEB),
            current=server,
            explicit=server,
            pinned=None,
            normalize_url=normalize_url,
        )
        assert isinstance(request, Redemption)
        fields = request.access.receipt_fields()
        assert set(fields) == {"approval_binding"}
        assert not public_names(fields["approval_binding"])
        row = {**fields, "space_id": "s"}
        assert service.resume_service(server, row, ENV) is not None
        assert service.resume_service(OTHER if server == API else API, row, ENV) is None


def test_installed_host_service_and_local_bindings_are_operations_or_declared_data() -> (
    None
):
    from dataclasses import fields

    from hermes.adapters.hosts.hermes.assembly import native

    for port, expected in (
        (
            native.service,
            {"invite_example", "login_help", "key_pattern", "invitation_pattern"},
        ),
        (native.local, {"profiles", "applications"}),
        (native.host, {"name", "hints"}),
    ):
        data = {f.name for f in fields(port) if not callable(getattr(port, f.name))}
        assert data == expected
    from hermes.ports.profiles import ProfileStore

    methods = {name for name in vars(ProfileStore) if not name.startswith("_")}
    assert public_names(native.local.profiles) == methods
    assert all(callable(getattr(native.local.profiles, key)) for key in methods)
    assert public_names(native.local.applications) == {
        "read",
        "find",
        "keep",
        "reserve_check",
        "save_check",
        "baseline",
        "matches_baseline",
        "introductions",
        "awaiting_introduction",
        "claim_introduction",
        "claim_welcome",
    }
    for target in (OTHER, API):
        client = native.service.client(target, "example")
        assert public_names(client) == set(
            [
                "url",
                "key",
                "web_login",
                "identity",
                "me",
                "assistant_scope",
                "resolve_automatic_project",
                "match_anchors",
                "recording_check",
                "location_check",
                "status",
                "get_session",
                "get_session_messages",
                "open_session",
                "search",
                "get_profile",
                "list_memories",
                "consolidate",
                "get_task",
                "add_messages",
                "import_status",
                "collab_task",
                "navigation",
                "end_activity",
                "call_mcp_tool",
            ]
        )
        assert public_names(native.service.workspace(client)) == set(
            [
                "attach",
                "browse",
                "check",
                "configure",
                "connector",
                "connectors",
                "create",
                "create_connector",
                "introduction",
                "latest_application",
                "progress",
                "project",
                "select",
                "settings",
                "sources",
                "summarize",
                "sync",
                "update",
            ]
        )


def test_sign_in_command_and_saved_approval_metadata_round_trip() -> None:
    import pytest

    from hermes.infra.approval_store import (
        approval_receipt,
        stored_receipt,
    )
    from hermes.ports.onboarding import BrowserLogin

    for command in ("cloud", "sign-in"):
        result = service.resolve_access(
            command,
            (API, WEB),
            current=API,
            explicit=None,
            pinned=None,
            normalize_url=normalize_url,
        )
        assert result == BrowserLogin(API, "sign-in", True)

    for marker in (
        {"paired": False},
        {"deployment": "different"},
        {"provider": "additional"},
    ):
        saved = {"server": OTHER, "request_id": "R", **marker}
        view = approval_receipt(saved)
        assert set(view) == {"server", "request_id", "approval_binding"}
        assert stored_receipt(dict(view)) == saved
        with pytest.raises(ValueError):
            stored_receipt({**view, **marker})
        with pytest.raises(ValueError):
            stored_receipt({**view, "approval_binding": object()})


def test_runtime_identity_retains_role_and_partial_membership_evidence() -> None:
    import pytest

    from hermes.adapters.services import results
    from hermes.core.memory.scope import verified_projects
    from hermes.ports.memory import ControlBlockedError

    internal = {"provider": "internal", "paired": True, "route": "private"}
    subject = {"id": "P", "name": "Member", "role": "admin"}
    project = {"id": "A", "name": "Alpha", "access": "member", "archived_at": None}
    raw = {
        "subject": {**subject, **internal},
        "projects": [{**project, **internal}],
        "is_team_admin": True,
        **internal,
    }
    identity = results.identity(raw)
    assert identity == {
        "subject": subject,
        "projects": [project],
        "is_team_admin": True,
    }
    assert verified_projects(identity) == [project]
    for flag in ({"has_more": True}, {"next_cursor": "more"}):
        with pytest.raises(ControlBlockedError):
            verified_projects(results.identity({**raw, **flag}))
    settings = {"outside_projects": False, "project_modes": {}}
    assert results.scope({**settings, **internal}) == settings
    assert "provider" in raw["subject"]
